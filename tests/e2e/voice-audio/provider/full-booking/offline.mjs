import { AriLoopbackProtocolCore } from "../../../../../tools/voice-d2-live-provider/ari-loopback-leg.mjs";
import { paceReturnAudio } from "./playback.mjs";

import test from "node:test";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { publishReadback } from "./readback-ipc.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import hosting from "../../../../../apps/voice-media-worker/src/providers/native-voice/hosted-native-websocket.ts";
import echo from "../../../../../apps/voice-media-worker/src/media/confirmation-echo-reference.ts";
import {
  observeReadback,
  validReadbackStats,
} from "./readback-observation.mjs";
import gemini from "../../../../../apps/voice-media-worker/src/providers/native-voice/gemini-live-duplex-session.ts";
import routes from "../../../../../apps/voice-media-worker/src/server/native-voice-route.ts";
import wiring from "../../../../../apps/voice-media-worker/src/server/native-confirmation-wiring.ts";
import apiClient from "../../../../../apps/voice-media-worker/src/server/voice-api-client.ts";
import contracts from "../../../../../packages/contracts/src/voice-agent-tools.ts";
import { setImmediate as drain } from "node:timers/promises";

import {
  connectionCounts,
  judgmentRows,
  observeVertex,
  providerDiagnostics,
  trackConsent,
  transcriptShape,
} from "./provider-trace.mjs";
import { createApiObserverCore } from "../../../../../tools/voice-d2-live-provider/api-observer-proxy.mjs";
import {
  B01_POLICY,
  B01_REJECT_POLICY,
  B02_PICKUP_TIME,
  B03_PICKUP_TIME,
  DEV4_CASES,
  DEV4_FINAL_SPEND_MICROS,
  DEV4_POLICY,
  DEV4_TASK_MAX_BUDGET_USD,
  DEV5_POLICY,
  MAX_CONFIRMATION_PCM16_BYTES,
  MIN_TAIPEI_MIDNIGHT_MARGIN_MS,
  SCHEDULED_DISPATCH_EXPECTATIONS,
  SCENARIO_POLICIES,
  TASK_MAX_BUDGET_USD,
  WORKER_PLAYBACK_STATES,
  branchPlaybackStates,
  profile,
  phrases,
  assertTaipeiMidnightMargin,
  authorizeBudget,
  authorizeCallBudget,
  callCost,
  callLimitMicros,
  callerVoices,
  cases,
  decisiveAnswers,
  dev5Branches,
  evaluateCancelFeeAnswer,
  evaluateDualCancelFeeAnswer,
  formatOtpSpeech,
  isB02AuthoritativeReadback,
  isB03AuthoritativeReadback,
  isB03TimingOnlyChangeProposal,
  isB04AuthoritativeReadback,
  isB04CancelProposalForOrder,
  matchesTaipeiSlot,
  msUntilTaipeiMidnight,
  nextTurn,
  answerQuestion,
  policyForScenario,
  scheduledDispatchExpectation,
  tomorrowTaipeiSlot,
  usageSample,
  maxCallMs,
  maxConnections,
  maxReadbackCorrections,
  maxRepeatedAnswers,
  stopMicros,
  pardonLimit,
  maxConsentConnections,
  unmeteredConsentMicros,
  unmeteredJudgmentMicros,
} from "./policy.mjs";
import {
  resolveObservedUsageMicros,
  sanitizeCallSnapshot,
  sanitizeCallerSummary,
} from "./supervise.mjs";
import {
  DEV4_ARCHIVED_LAST_RUN,
  DEV4_ARCHIVED_SPEND_MICROS,
  checkHistory,
  dev4ArchivedRuns,
  dev5Authorized,
  dev5PinnedRun36,
  dev5PinnedRun37,
  dev5PinnedRun38,
  dev5PinnedRun39,
  dev5PinnedRun40,
  dev5PinnedRun41,
  dev5PinnedRun60,
  dev5PinnedRuns,
  dev5PinnedTimeoutRun35,
  dev5PinnedZeroSpendRun42,
  dev5PinnedZeroSpendRuns,
  evaluatePaidGate,
  hasNoSpendEvidence,
  priorSpend as priceHistory,
} from "./prior-spend.mjs";
import { heardText, scriptsFrom } from "./walkthrough/receipt-script.mjs";
import {
  extractBookingLookupTarget,
  resolveBookingLookupStep,
  selectAuthorizedBooking,
} from "./walkthrough/gemini.mjs";
import { speech as walkthroughSpeech } from "./walkthrough/shared.mjs";
import {
  README_PATH,
  needsIsolatedCall,
  checkChangeScope,
} from "./change-scope.mjs";
import { geocode } from "./maps.mjs";
import {
  capture,
  readbackSpeech,
  SYNTHETIC_CALLER_NUMBER,
  SYNTHETIC_REVIEW_CALLER_NUMBER,
} from "./media.mjs";
import {
  encodeWavPcm16,
  packetizeUlaw20ms,
  ulawToPcm16Le,
} from "../../sip-to-llm-sim/audio-synth.mjs";
import output from "../../../../../apps/voice-media-worker/src/server/native-booking-output.ts";
import composition from "../../../../../apps/voice-media-worker/src/server/provider-composition.ts";
import eligibility from "../../../../../apps/api/src/modules/vehicle-eligibility/runtime-eligibility-evaluator.service.ts";
import wire from "../../../../../apps/api/src/common/snake-case.interceptor.ts";
import { heartbeatMs, startDriverApp } from "./driver-app.mjs";
import * as callerModule from "./caller.mjs";
import {
  DEFAULT_FIXED_CLIPS_DIR,
  checkClips,
  createSenseRecognizer,
  intelligible,
  loadFixedClips,
  spokenReviewPhone,
  startListening,
  synthesizeOtpClip,
} from "./caller.mjs";
import {
  answerWaitMs,
  classifyPreConfirmationDrift,
  converse,
  verdict,
  until,
  stallCode,
} from "./conversation.mjs";
import { settle } from "./settlement.mjs";
import db from "./database.ts";
import serviceAreaModule from "../../../../../apps/api/src/modules/service-area/service-area.service.ts";
import registryModule from "../../../../../apps/api/src/modules/regulatory-registry/regulatory-registry.service.ts";
import auditModule from "../../../../../apps/api/src/modules/audit-notification/audit-notification.service.ts";
import driverProfileModule from "../../../../../apps/api/src/modules/driver-profile/driver-profile.service.ts";
import opsEventsModule from "../../../../../apps/api/src/common/ops-dispatch-events.service.ts";
import rebookCapacityModule from "../../../../../apps/api/src/modules/voice-booking/voice-rebook-capacity.ts";
import serviceProductModule from "../../../../../apps/api/src/modules/service-product/service-product.service.ts";
import vehicleEligibilityModule from "../../../../../apps/api/src/modules/vehicle-eligibility/vehicle-eligibility.service.ts";
import voiceDraftModule from "../../../../../apps/api/src/modules/voice-booking/voice-booking-draft.service.ts";
import voicePortsModule from "../../../../../apps/api/src/modules/voice-booking/voice-domain-tool-ports.ts";
import voiceHandoffPortsModule from "../../../../../apps/api/src/modules/voice-booking/voice-handoff-tool-ports.ts";
import voiceContactModule from "../../../../../apps/api/src/modules/voice-booking/voice-contact.service.ts";
import canonicalJsonModule from "../../../../../apps/api/src/common/idempotency/canonical-json.ts";
import { encodeRtpPacket } from "../../sip-to-llm-sim/sip-rtp-ua.mjs";
import { formatSafeStructuredLog } from "../../../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";
import geo from "../../../../../apps/api/src/modules/geo/google-geo.provider.ts";
import locations from "../../../../../apps/api/src/modules/geo/voice-location.service.ts";
import services from "../../../../../apps/api/src/modules/geo/geo.service.ts";
import configs from "../../../../../apps/api/src/modules/geo/geo-provider-config.service.ts";
import profiles from "../worker-profile.ts";
import clients from "../../../../../apps/voice-media-worker/src/server/workload-identity-token-source.ts";
import sessions from "../../../../../apps/api/src/modules/voice-booking/voice-session.repository.ts";
import auth from "../../../../../apps/api/src/config/auth-startup-config.ts";
import maps from "../../../../../apps/api/src/common/map-provider/map-provider-config.ts";
import snapshots from "../../../../../apps/api/src/modules/voice-booking/voice-dialogue-snapshot-crypto.ts";
import consent from "../../../../../apps/voice-media-worker/src/providers/native-voice/spoken-consent.ts";
import {
  answerStartObserver,
  answerSummary,
  apiEnvironment,
  checkApiAuth,
  collectReadback,
  expireCall,
  followPrompts,
  watchReadback,
  ingressOptions,
  observeChild,
  projectLocationDiagnostics,
  describeCall,
  workerMessages,
} from "./runtime.mjs";

// The gate reads receipt bytes. Synthetic histories below build objects.
const priorSpend = (env, runs, receiptFor, jobsFor, options) =>
  priceHistory(
    env,
    runs,
    (run) => {
      const receipt = receiptFor(run);
      return receipt == null ? null : JSON.stringify(receipt);
    },
    jobsFor,
    undefined,
    options,
  );

const apiArgs = {
  run: { runId: "unit", connectionString: "isolated" },
  fixture: { routeProfileVersion: 1 },
  report: { candidate_sha: "a".repeat(40) },
  principal: "unit-principal",
  audience: "https://voice-api.invalid/unit",
  mediaKey: "unit-media-key",
};

test("isolated API passes both production startup validators with fresh keys", () => {
  const env = apiEnvironment(apiArgs);
  const diagnostics = { codes: [], issues: [] };
  checkApiAuth(env, diagnostics);
  assert.deepEqual(diagnostics, { codes: [], issues: [] });
  const { environment, config } = auth.validateAuthStartupConfig(env);
  assert.equal(environment, "local");
  assert.equal(env.AUTH_MODE, "explicit");
  assert.equal(config.oidc.mockModeEnabled, false);
  assert.equal(config.internalKey.enforced, true);
  assert.equal(env.ALLOW_INSECURE_DEV_AUTH, undefined);
  assert.equal(env.DRTS_DEV_MFA_WAIVED, undefined);
  const [principal] = JSON.parse(
    env.WORKLOAD_IDENTITY_GOOGLE_SERVICE_PRINCIPALS,
  );
  assert.deepEqual(principal.allowedTokenAudiences, [apiArgs.audience]);
  assert.equal(principal.serviceAccountEmail, apiArgs.principal);
  assert.equal(
    maps.resolveMapProviderRuntimeConfig(env).effectiveBackend,
    "google",
  );
  assert.equal(
    new configs.GeoProviderConfigService(env).getHealth().provider,
    "google",
  );
  assert.ok(snapshots.resolveDialogueSnapshotEncryptionKey(env));
  // Without both, the API would never ask the worker to finalize a recording.
  assert.equal(env.VOICE_MEDIA_WORKER_BASE_URL, "http://127.0.0.1:13002");
  assert.equal(env.VOICE_MEDIA_INTERNAL_KEY, apiArgs.mediaKey);
  const other = apiEnvironment(apiArgs);
  const keys = new Set();
  for (const name of [
    "JWT_SECRET",
    "COOKIE_SECRET",
    "CSRF_SECRET",
    "SESSION_SECRET",
    "DRTS_INTERNAL_KEY",
    "PASSENGER_SUBJECT_PEPPER",
    "PASSENGER_RIDE_TOKEN_PEPPER",
    "VOICE_DIALOGUE_SNAPSHOT_ENCRYPTION_KEY",
  ]) {
    for (const value of [env[name], other[name]]) {
      assert.ok(value?.length >= 32 && !auth.isWeakSecret(value));
      assert.ok(!keys.has(value));
      keys.add(value);
    }
  }
});

test("API boot errors expose only issue codes and controls, even when messages contain values", () => {
  for (const [mode, code] of [
    [undefined, "MISSING_CONTROL"],
    ["private-input", "INVALID_FORMAT"],
  ]) {
    const env = { ...apiEnvironment(apiArgs), AUTH_MODE: mode };
    const diagnostics = { codes: [], issues: [] };
    assert.throws(
      () => auth.validateAuthStartupConfig(env),
      auth.AuthConfigurationError,
    );
    assert.throws(
      () => checkApiAuth(env, diagnostics),
      /^Error: AuthConfigurationError$/,
    );
    assert.deepEqual(JSON.parse(formatSafeStructuredLog({ diagnostics })), {
      diagnostics: {
        codes: ["AUTH_CONFIGURATION_ERROR"],
        issues: [{ code, control: "AUTH_MODE" }],
      },
    });
  }
});

test("child diagnostics keep complete reason codes without log context", async () => {
  const diagnostics = { codes: [] };
  const stream = new PassThrough();
  const done = once(observeChild(stream, diagnostics), "close");
  stream.write("[AUTH_GOOGLE_WORKLOAD_IDENTITY_FALLBACK_DENIED] rea");
  stream.write("son=UNKNOWN_ERR");
  stream.write("OR route=POST /private/unit?reason=PATH_VALUE\r\n");
  stream.write("reason=UNKNOWN_ERROR email=private@example.invalid\n");
  stream.write("message=private reason=PRIVATE_MESSAGE\n");
  stream.write("reason=WORKLOAD_ISSUER_MISMATCH\u001b[0m\n");
  stream.write("reason=WORKLOAD_ISSUER_MISMATCH route=GET /private\n");
  stream.write("reason=PRIVATE");
  stream.write(
    "@example.invalid\nreason=PRIVATE/path\nreason=PRIVATE.data.signature\n",
  );
  stream.write(
    "reason=Mixed_Case\nreason=OTP123456\nreason=" + "X".repeat(65) + "\n",
  );
  stream.end("reason=WORKLOAD_ASSERTION_MISSING");
  await done;
  assert.deepEqual(JSON.parse(formatSafeStructuredLog(diagnostics)), {
    codes: [
      "UNKNOWN_ERROR",
      "WORKLOAD_ISSUER_MISMATCH",
      "WORKLOAD_ASSERTION_MISSING",
    ],
  });
});

test("D2 keeps API error codes on their own failures without changing response bytes", async () => {
  const report = {
    ...apiArgs.report,
    failures: [],
    api: [],
    diagnostics: { codes: [] },
  };
  const responses = new Map();
  const core = createApiObserverCore(
    ingressOptions({}, report, async (url) => {
      return new Response(responses.get(new URL(url).pathname), {
        status: 401,
        headers: { "x-drts-candidate-sha": report.candidate_sha },
      });
    }),
  );
  const routes = [
    ["pbx/admissions", "pbx_admission", "JWT_INVALID"],
    ["pbx-carrier-recovery", "recovery", "INTERNAL_KEY_REQUIRED"],
    ["capabilities", "capability", "AUTH_REQUIRED"],
    ["sessions/private/tool-executions", "tool_execution", "JWT_INVALID"],
  ];
  const submit = async (path, body) => {
    const url = "/callcenter/voice/" + path;
    responses.set("/api" + url, body);
    const result = await core.handleRequest({
      url,
      method: "POST",
      body: "{}",
    });
    assert.equal(result.statusCode, 401);
    assert.ok(result.body.toString() === body);
  };
  const envelope = (code) =>
    JSON.stringify({
      error: {
        code,
        message: "PRIVATE_MESSAGE",
        details: { route: "/private", reason: "PRIVATE_DETAIL" },
      },
    });
  for (const [path, , code] of routes) await submit(path, envelope(code));
  const safe = JSON.parse(formatSafeStructuredLog(report));
  assert.deepEqual(
    safe.failures,
    routes.map(([, route, error_code]) => ({ route, status: 401, error_code })),
  );
  assert.deepEqual(safe.diagnostics.codes, [
    "JWT_INVALID",
    "INTERNAL_KEY_REQUIRED",
    "AUTH_REQUIRED",
  ]);
  assert.equal(safe.api.at(-1).error_code, "JWT_INVALID");
  for (const value of [
    "PRIVATE/path",
    "PRIVATE@unit.invalid",
    "PRIVATE.data.signature",
    "PRIVATE message",
    "PRIVATE1234",
    "Private",
    ["PRIVATE"],
    null,
  ])
    await submit("sessions/private/tool-executions", envelope(value));
  await submit("pbx/admissions", "PRIVATE non-JSON response");
  const log = formatSafeStructuredLog(report);
  assert.doesNotMatch(log, /private/i);
  assert.deepEqual(JSON.parse(log).diagnostics, safe.diagnostics);
  assert.ok(report.failures.slice(routes.length).every((f) => !f.error_code));
});

test("location diagnostics project only integers, booleans and fixed enums, never raw refs or addresses", () => {
  const refs = new Set();
  assert.deepEqual(
    projectLocationDiagnostics(
      "resolve_location",
      { mode: "search", field: "pickup" },
      {
        candidates: [
          { label: "私密地址一" },
          { label: "私密地址二" },
          { label: "私密地址三" },
        ],
        resolution_state: "selection_required",
      },
      refs,
      true,
    ),
    {
      tool: "resolve_location",
      mode: "search",
      field: "pickup",
      candidates: 3,
      resolution_state: "selection_required",
      has_location_ref: false,
    },
  );
  assert.deepEqual(
    projectLocationDiagnostics(
      "resolve_location",
      { mode: "select", field: "dropoff", candidate_ref: "cand_1" },
      {
        candidates: [],
        resolution_state: "resolved",
        location_ref: "loc_private_ref",
      },
      refs,
      true,
    ),
    {
      tool: "resolve_location",
      mode: "select",
      field: "dropoff",
      candidates: 0,
      resolution_state: "resolved",
      has_location_ref: true,
    },
  );
  assert.deepEqual([...refs], ["dropoff:loc_private_ref", "dropoff:cand_1"]);
  assert.deepEqual(
    projectLocationDiagnostics(
      "prepare_booking",
      {
        pickup_location_ref: "loc_never_selected",
        dropoff_location_ref: "loc_private_ref",
      },
      undefined,
      refs,
      true,
    ),
    {
      tool: "prepare_booking",
      succeeded: true,
      pickup_ref_selected: false,
      dropoff_ref_selected: true,
      pickup_selected_by_server: false,
      dropoff_selected_by_server: false,
    },
  );
  // The model sent search results. The server either finds the selection made
  // from them or makes the only possible one itself, and then says so.
  const prepare = (data, succeeded = true, known = refs) => {
    const call = projectLocationDiagnostics(
      "prepare_booking",
      { pickup_location_ref: "task_private", dropoff_location_ref: "cand_1" },
      data,
      known,
      succeeded,
    );
    assert.ok(!/private|cand_1/.test(JSON.stringify(call)));
    return [
      call.pickup_ref_selected,
      call.dropoff_ref_selected,
      call.pickup_selected_by_server,
      call.dropoff_selected_by_server,
    ];
  };
  const chosen = { field: "pickup", location_ref: "loc_private_server" };
  const completed = { selected_locations: [chosen] };
  assert.deepEqual(prepare(completed), [false, true, true, false]);
  assert.deepEqual(prepare(completed, false), [false, true, false, false]);
  for (const selected_locations of [
    undefined,
    "pickup",
    [null],
    [{ ...chosen, field: "桃園市" }],
    [{ field: "pickup" }],
    [{ ...chosen, location_ref: "" }],
  ])
    assert.deepEqual(prepare({ selected_locations }), [
      false,
      true,
      false,
      false,
    ]);
  assert.deepEqual(prepare({}, true, new Set()), [false, false, false, false]);
  assert.deepEqual(prepare({}, true, new Set(["dropoff:task_private"])), [
    false,
    false,
    false,
    false,
  ]);
  for (const [mode, succeeded] of [
    ["search", true],
    ["select", false],
  ]) {
    projectLocationDiagnostics(
      "resolve_location",
      { mode, field: "pickup" },
      { location_ref: "unselected" },
      refs,
      succeeded,
    );
    assert.equal(refs.size, 2);
  }
  assert.equal(
    projectLocationDiagnostics(
      "prepare_booking",
      { pickup_location_ref: "loc_private_ref" },
      null,
      refs,
      true,
    ).pickup_ref_selected,
    false,
  );
  // Unmapped or injected values can never leave this function as free text.
  const sanitized = projectLocationDiagnostics(
    "resolve_location",
    { mode: "'; DROP TABLE", field: "桃園市中壢區" },
    { candidates: "not-an-array", resolution_state: "made_up_state" },
    new Set(),
    false,
  );
  assert.deepEqual(sanitized, {
    tool: "resolve_location",
    mode: "unknown",
    field: "unknown",
    candidates: 0,
    resolution_state: "unknown",
    has_location_ref: false,
  });
  assert.ok(!JSON.stringify(sanitized).includes("桃園"));
});

test("location diagnostics reach the receipt through the real ingress without leaking the response body", async () => {
  const report = {
    ...apiArgs.report,
    failures: [],
    api: [],
    diagnostics: { codes: [] },
  };
  const privateLabel = "桃園市中壢區機密地標九十九號";
  const responses = new Map();
  const core = createApiObserverCore(
    ingressOptions({}, report, async (url) => {
      return new Response(responses.get(new URL(url).pathname), {
        status: 200,
        headers: { "x-drts-candidate-sha": report.candidate_sha },
      });
    }),
  );
  const submit = async (toolCall, resBody) => {
    responses.set(
      "/api/callcenter/voice/sessions/s/tool-executions",
      JSON.stringify(resBody),
    );
    const result = await core.handleRequest({
      url: "/callcenter/voice/sessions/s/tool-executions",
      method: "POST",
      body: JSON.stringify({ toolCall }),
    });
    assert.equal(result.statusCode, 200);
  };
  await submit(
    {
      id: "c1",
      name: "resolve_location",
      args: { mode: "search", field: "pickup" },
    },
    {
      data: {
        outcome: "needs_input",
        data: {
          candidates: [{ label: privateLabel }, {}],
          resolution_state: "selection_required",
        },
      },
    },
  );
  await submit(
    {
      id: "c2",
      name: "resolve_location",
      args: { mode: "select", field: "pickup" },
    },
    {
      data: {
        outcome: "ok",
        data: {
          candidates: [],
          resolution_state: "resolved",
          location_ref: "loc_secret",
        },
      },
    },
  );
  await submit(
    {
      id: "c3",
      name: "prepare_booking",
      args: {
        pickup_location_ref: "loc_secret",
        dropoff_location_ref: "loc_other",
      },
    },
    {
      data: {
        outcome: "ok",
        data: {
          selected_locations: [{ field: "dropoff", location_ref: "loc_new" }],
        },
      },
    },
  );
  assert.deepEqual(report.diagnostics.location_calls, [
    {
      tool: "resolve_location",
      mode: "search",
      field: "pickup",
      candidates: 2,
      resolution_state: "selection_required",
      has_location_ref: false,
    },
    {
      tool: "resolve_location",
      mode: "select",
      field: "pickup",
      candidates: 0,
      resolution_state: "resolved",
      has_location_ref: true,
    },
    {
      tool: "prepare_booking",
      succeeded: true,
      pickup_ref_selected: true,
      dropoff_ref_selected: false,
      pickup_selected_by_server: false,
      dropoff_selected_by_server: true,
    },
  ]);
  const log = formatSafeStructuredLog(report);
  assert.doesNotMatch(log, /桃園|loc_secret|loc_other|loc_new/);
});

const pending = {
  history: ["request", "route"],
  scenario: "B01",
  drained: true,
  ready: true,
  session: {
    voice_session_id: "session",
    control_owner: "ai",
    confirmation_state: "awaiting_answer",
    active_confirmation_id: "ticket",
    state: "awaiting_answer",
    effect: "create_booking",
    timing: "on_demand",
    route_matches: true,
    playback_generation: 1,
    armed_after_playback_seq: "42",
  },
  armed: {
    session: "session",
    confirmation: "ticket",
    sequence: 42,
    generation: 1,
  },
};

test("branch on actual question, never on a verbal request to confirm alone", () => {
  assert.equal(answerQuestion("请 问 您 在 哪 上 车", []), "pickup");
  assert.equal(answerQuestion("您的目的地是哪裡", []), "dropoff");
  assert.equal(answerQuestion("乘客有幾位", []), "party");
  assert.equal(answerQuestion("要預約嗎", []), "timing");
  assert.equal(answerQuestion("請確認", []), "repeat");
  const session = { ...pending.session, confirmation_state: "absent" };
  const args = { ...pending, session, question: "上車在哪裡" };
  assert.equal(nextTurn(args), "pickup");
  assert.throws(
    () => nextTurn({ ...args, history: ["pickup", "pickup", "pickup"] }),
    /loop/,
  );
  assert.equal(DEV4_POLICY.maxTurns, 10);
  assert.throws(
    () =>
      nextTurn({
        ...args,
        history: Array(DEV4_POLICY.maxTurns).fill("request"),
      }),
    /turn_limit/,
  );
});

test("an unmapped question earns at most pardonLimit retries, never on silence", () => {
  assert.equal(answerQuestion(" ", []), null);
  assert.equal(answerQuestion("", []), null);
  for (let used = 0; used < pardonLimit; used++)
    assert.equal(
      answerQuestion("今天天氣真好", Array(used).fill("pardon")),
      "pardon",
    );
  assert.equal(
    answerQuestion("今天天氣真好", Array(pardonLimit).fill("pardon")),
    null,
  );
  // A pardon never leaks into the final decision or masks a real field.
  assert.equal(answerQuestion("上車在哪裡", ["pardon", "pardon"]), "pickup");
});

test("affirm only follows an already-given answer that names no contradicting street", () => {
  // Already gave this field, and the readback names only the fixed street.
  assert.equal(
    answerQuestion("上車地中山路一百號對嗎", ["request", "pickup"]),
    "affirm",
  );
  assert.equal(
    answerQuestion("從中山路一百號上車到中央路二十號下車對嗎", [
      "request",
      "route",
    ]),
    "affirm",
  );
  // A readback that names a different street must be corrected, not affirmed.
  assert.equal(
    answerQuestion("上車地中正路一百號對嗎", ["request", "pickup"]),
    "pickup",
  );
  assert.equal(
    answerQuestion("到中正路二十號下車對嗎", ["request", "dropoff"]),
    "dropoff",
  );
  // Nothing has been said yet, so a confirm-style question still recites.
  assert.equal(answerQuestion("上車地中山路一百號對嗎", []), "pickup");
  // A generic confirm with no identifiable field is still a full repeat.
  assert.equal(answerQuestion("請確認", ["request", "pickup"]), "repeat");
  const session = { ...pending.session, confirmation_state: "absent" };
  assert.equal(
    nextTurn({
      ...pending,
      session,
      history: ["request", "pickup"],
      question: "上車地中山路一百號對嗎",
    }),
    "affirm",
  );
});

test("affirm never leaks into the proposal readback stage", () => {
  const args = {
    ...pending,
    history: ["request", "pickup"],
    session: { ...pending.session, confirmation_state: "readback_playing" },
  };
  assert.equal(nextTurn({ ...args, question: "上車地中山路一百號對嗎" }), null);
  assert.equal(nextTurn({ ...args, question: "對，沒錯" }), null);
});

test("same slot, playback watermark and generation gate both decisions", () => {
  for (const scenario of ["B01", "B01-reject"]) {
    const args = { ...pending, scenario };
    assert.equal(nextTurn(args), scenario === "B01" ? "confirm" : "reject");
    for (const change of [
      { drained: false },
      { ready: false },
      { armed: null },
      { history: ["request", "reject"] },
    ]) {
      assert.equal(nextTurn({ ...args, ...change }), null);
    }
    for (const change of [
      { session: "different" },
      { sequence: 43 },
      { generation: 2 },
      { confirmation: "stale" },
    ]) {
      assert.equal(
        nextTurn({ ...args, armed: { ...pending.armed, ...change } }),
        null,
      );
    }
    for (const change of [
      { control_owner: "human" },
      { state: "readback_playing" },
      { effect: "cancel_booking" },
      { timing: "scheduled" },
      { route_matches: false },
      { confirmation_state: "readback_playing" },
    ]) {
      assert.equal(
        nextTurn({ ...args, session: { ...pending.session, ...change } }),
        null,
      );
    }
  }
});

test("both Vertex sockets share the call stop and leave room for delayed usage", async (t) => {
  const trace = diagnostics();
  const { normal, confirmation } = localVertex(t, trace.wrap);
  const child = await confirmation();
  const charge = (socket, tokens) =>
    socket.frame({
      usageMetadata: { promptTokenCount: tokens, totalTokenCount: tokens },
    });
  // Input is priced at three micros per token. Cross the threshold on
  // the isolated socket with the smallest possible input-only sample.
  charge(normal, 199_999);
  await drain();
  assert.ok(!trace.messages.some((msg) => msg.stop));
  charge(child, 1);
  await drain();
  assert.equal(trace.messages.at(-1).stop, true);
  const usage = trace.messages
    .filter((msg) => msg.usage)
    .map(({ socket, usage }) => ({ socket, ...usage }));
  const cost = callCost({ connections: 2, usage, geo_micros: 0 });
  assert.equal(cost.cost_micros, 600_000);
  assert.equal(cost.cost_micros, stopMicros);
  assert.equal(callLimitMicros - stopMicros, 150_000);
});

test("all DEV-5 calls fit the authorized duration and existing budget gate", () => {
  assert.equal(maxCallMs, 355_000);
  assert.ok(maxCallMs < 6 * 60_000);
  assert.deepEqual(cases, ["B02", "B03", "C01-B04"]);
  assert.equal(TASK_MAX_BUDGET_USD, 5.0);
  // DEV-5 per-call reservation: spent + 750_000 <= 4_500_000 (max prior 3_750_000).
  assert.equal(authorizeBudget(35, 1, 0), 0);
  assert.equal(authorizeBudget(35, 1, 3_750_000), 3_750_000);
  assert.throws(() => authorizeBudget(35, 2, 0), /budget_exhausted/);
  assert.throws(() => authorizeBudget(35, 1, 3_750_001), /budget_exhausted/);
  // Per-call gate stops Call 2 or Call 3 before dialing when adding 750_000 exceeds 4_500_000.
  assert.equal(authorizeCallBudget(3_600_000), 3_600_000);
  assert.throws(
    () => authorizeCallBudget(3_600_000 + 200_000),
    /budget_exhausted/,
  );
  assert.equal(authorizeCallBudget(3_400_000), 3_400_000);
  assert.equal(authorizeCallBudget(3_400_000 + 200_000), 3_600_000);
  assert.throws(
    () => authorizeCallBudget(3_400_000 + 400_000),
    /budget_exhausted/,
  );
  assert.throws(() => authorizeCallBudget(-1), /budget_exhausted/);
  assert.throws(() => authorizeCallBudget("01"), /budget_exhausted/);
  assert.equal(
    authorizeBudget(19, 1, 2_510_598, {
      maxBudgetUsd: DEV4_TASK_MAX_BUDGET_USD,
      callCount: DEV4_CASES.length,
    }),
    2_510_598,
  );
  assert.throws(
    () =>
      authorizeBudget(19, 2, 2_510_598, {
        maxBudgetUsd: DEV4_TASK_MAX_BUDGET_USD,
        callCount: DEV4_CASES.length,
      }),
    /budget_exhausted/,
  );
});

test("the US$8 DEV-4 archived cap admits both calls of run 33 at the verified cumulative spend and rejects beyond it", () => {
  // 4,462,085 through run 31 plus 31,080 for run 32. Both pending calls
  // (2 * callLimitMicros = 1,500,000) must fit under 8,000,000 - 500,000.
  const dev4Opts = {
    maxBudgetUsd: DEV4_TASK_MAX_BUDGET_USD,
    callCount: DEV4_CASES.length,
  };
  assert.equal(authorizeBudget(33, 1, 4_493_165, dev4Opts), 4_493_165);
  assert.throws(
    () => authorizeBudget(33, 2, 4_493_165, dev4Opts),
    /budget_exhausted/,
  );
  assert.throws(
    () => authorizeBudget(33, 1, 6_000_001, dev4Opts),
    /budget_exhausted/,
  );
});

test("budget covers failures across runs, never retries or unpriced samples", () => {
  const dev4Opts = {
    maxBudgetUsd: DEV4_TASK_MAX_BUDGET_USD,
    callCount: DEV4_CASES.length,
  };
  assert.equal(authorizeBudget("4", "1", "0", dev4Opts), 0);
  // US$8 DEV-4 task cap: threshold is 8e6 - 500_000 = 7_500_000; two calls at
  // callLimitMicros=750_000 reserve 1_500_000, so the boundary prior is
  // 6_000_000 (unchanged formula, DEV-4 cap preserved untouched).
  assert.equal(authorizeBudget("5", "1", "6000000", dev4Opts), 6000000);
  for (const n of [0, -1, NaN, undefined, "01"])
    assert.throws(() => authorizeBudget(n, "1", 0, dev4Opts));
  for (const cost of [6000001, 7000000, -1, "", undefined, "0.1"])
    assert.throws(() => authorizeBudget(4, 1, cost, dev4Opts));
  assert.throws(() => authorizeBudget(1, 2, 0, dev4Opts));
  assert.equal(
    usageSample({
      promptTokenCount: 100,
      totalTokenCount: 120,
      responseTokenCount: 15,
    }).micros,
    540,
  );
  assert.throws(() =>
    usageSample({
      promptTokenCount: 100,
      totalTokenCount: 101,
      candidatesTokenCount: 5,
    }),
  );
  assert.throws(() => usageSample({ totalTokenCount: 123 }));
  const env = {
    VOICE_NATIVE_PROVIDER: profile.provider,
    VOICE_NATIVE_ROUTE_ENABLED: "true",
    VOICE_NATIVE_HOSTED_TRANSPORT_ENABLED: "true",
    VOICE_NATIVE_GEMINI_PROJECT: profile.project,
    VOICE_NATIVE_GEMINI_USE_METADATA_TOKEN: "true",
    VOICE_NATIVE_GEMINI_MODEL_ID: profile.model,
  };
  assert.equal(
    profiles.checkWorkerProfileConsistency(profile, env).reason,
    "protocol_unconfirmed",
  );
  assert.equal(
    profiles.checkWorkerProfileConsistency(profile, {
      ...env,
      VOICE_NATIVE_GEMINI_LOCATION: "elsewhere",
    }).reason,
    "region_mismatch",
  );
});

test("measured usage covers every socket and Geo, including calls that fail", () => {
  const empty = { connections: 0, usage: [], geo_micros: 0 };
  assert.deepEqual(callCost(empty), { usage_upper_micros: 0, cost_micros: 0 });
  assert.equal(callCost({ ...empty, geo_micros: 125 }).cost_micros, 125);
  const sample = usageSample({ promptTokenCount: 100, totalTokenCount: 120 });
  const first = { socket: 1, ...sample };
  const second = { socket: 2, ...sample };
  const paid = {
    connections: 2,
    usage: [first, first, second],
    geo_micros: 125,
  };
  assert.deepEqual(callCost(paid), {
    usage_upper_micros: 1620,
    cost_micros: 1745,
  });
  // Only a socket known to be an isolated judgment has a bounded price.
  const judged = (...sockets) => ({
    diagnostics: { judgments: sockets.map((socket) => ({ socket })) },
  });
  assert.equal(
    callCost({ ...paid, usage: [first], ...judged(2) }).cost_micros,
    540 + unmeteredJudgmentMicros + 125,
  );
  assert.equal(callCost({ ...paid, ...judged(2) }).cost_micros, 1745);
  assert.equal(
    callCost({ ...paid, connections: maxConnections, ...judged(2, 3, 4, 5) })
      .cost_micros,
    1745 + 3 * unmeteredJudgmentMicros,
  );
  // Its audio is never sent, so the consent connection may report nothing.
  const consent = { connections: 1, usage: [] };
  assert.equal(
    callCost({ ...paid, consent }).cost_micros,
    1745 + unmeteredConsentMicros,
  );
  assert.equal(
    callCost({ ...paid, consent: { ...consent, usage: [sample] } }).cost_micros,
    1745 + sample.micros,
  );
  for (const change of [
    { connections: maxConsentConnections + 1 },
    { connections: 0, usage: [sample] },
    { connections: undefined },
    { usage: undefined },
    { usage: [{ ...sample, micros: 1 }] },
  ])
    assert.throws(() =>
      callCost({ ...paid, consent: { ...consent, ...change } }),
    );
  for (const change of [
    { usage: [second], ...judged(2) },
    { usage: [], ...judged(1, 2) },
    { usage: [first], ...judged(3) },
    { connections: 3, ...judged(2) },
    { connections: maxConnections + 1, ...judged(2, 3, 4, 5, 6) },
    { connections: 0 },
    { connections: 3 },
    { usage: [] },
    { usage: [first] },
    { usage: [first, { ...second, micros: 0 }] },
    { geo_micros: -1 },
    { geo_micros: null },
  ])
    assert.throws(() => callCost({ ...paid, ...change }));
});

test("history charges failed calls by measured usage, accepts any owner prefix for the task branch, and refuses gaps or unverified receipts", () => {
  const env = {
    GITHUB_RUN_NUMBER: "4",
    GITHUB_RUN_ATTEMPT: "1",
    GITHUB_HEAD_REF: "claude2/task",
  };
  const run = {
    number: 1,
    databaseId: 49442290474,
    headSha: "15b9c0f333cf2a15ba082cc9872790b0b3fc7128",
    attempt: 1,
    status: "completed",
    event: "pull_request",
    headBranch: "codex/task",
    conclusion: "failure",
  };
  const boot = {
    ...run,
    number: 2,
    databaseId: 2,
    headSha: "a".repeat(40),
    headBranch: "gemini/task",
  };
  const paid = {
    ...run,
    number: 3,
    databaseId: 3,
    headSha: "b".repeat(40),
    headBranch: "claude2/task",
  };
  const history = [paid, boot, run];
  const receipt = (r) => ({
    sim_channel: "full_booking",
    run_id: String(r.databaseId),
    candidate_sha: r.headSha,
    stage: "finished",
    passed: false,
    cumulative_reserved_micros: 4500000,
    calls: ["B01", "B01-reject"].map((scenario) => ({
      ...profile,
      scenario,
      candidate_sha: r.headSha,
      geo_micros: 0,
      connections: 0,
      usage: [],
    })),
  });
  assert.equal(priorSpend(env, history, receipt), 0);
  const billed = receipt(paid);
  Object.assign(billed.calls[0], {
    connections: 1,
    usage: [
      {
        socket: 1,
        ...usageSample({ promptTokenCount: 100, totalTokenCount: 120 }),
      },
    ],
    geo_micros: 55,
  });
  assert.equal(
    priorSpend(env, history, (r) => (r === paid ? billed : receipt(r))),
    595,
  );
  for (const bad of [
    { run_id: "wrong" },
    { candidate_sha: boot.headSha },
    { stage: "budget_stop" },
    { calls: [] },
    { calls: [billed.calls[0], { ...billed.calls[1], connections: 1 }] },
  ])
    assert.throws(() =>
      priorSpend(env, history, (r) =>
        r === paid ? { ...billed, ...bad } : receipt(r),
      ),
    );
  for (const bad of [
    [run, paid],
    [run, boot, boot],
    [run, boot, { ...paid, attempt: 2 }],
    [run, boot, { ...paid, status: "queued" }],
    [run, boot, { ...paid, headBranch: "other" }],
    [run, boot, { ...paid, headBranch: "claude2/other-task" }],
  ])
    assert.throws(() => priorSpend(env, bad, receipt));
});

test("a run with no receipt counts as zero spend only when GitHub job data proves gcloud never ran, otherwise it fails closed", () => {
  const env = {
    GITHUB_RUN_NUMBER: "2",
    GITHUB_RUN_ATTEMPT: "1",
    GITHUB_HEAD_REF: "claude2/task",
  };
  const run = {
    number: 1,
    databaseId: 999,
    headSha: "c".repeat(40),
    attempt: 1,
    status: "completed",
    event: "pull_request",
    headBranch: "codex/task",
    conclusion: "skipped",
  };
  const history = [run];
  const receiptFor = () => null;
  const jobName = "B01 and refusal (ARI loopback, Vertex and private PostGIS)";
  const createStep = "Create a private one-task job from the image digest";
  const executeStep = "Run both calls without retry";
  // Whole job skipped (branch guard or fork PR mismatch) -> zero cost.
  assert.equal(
    priorSpend(env, history, receiptFor, () => [
      { name: jobName, conclusion: "skipped", steps: [] },
    ]),
    0,
  );
  // An earlier step (the budget gate) failed first, so both the job-create
  // and job-execute steps were skipped before any gcloud call -> zero cost.
  assert.equal(
    priorSpend(env, history, receiptFor, () => [
      {
        name: jobName,
        conclusion: "failure",
        steps: [
          { name: createStep, conclusion: "skipped" },
          { name: executeStep, conclusion: "skipped" },
        ],
      },
    ]),
    0,
  );
  for (const jobs of [
    null,
    [],
    [{ name: "some other job", conclusion: "skipped", steps: [] }],
    [{ name: jobName, conclusion: "failure", steps: [] }],
    [
      {
        name: jobName,
        conclusion: "failure",
        steps: [{ name: createStep, conclusion: "skipped" }],
      },
    ],
    [
      {
        name: jobName,
        conclusion: "failure",
        steps: [
          { name: createStep, conclusion: "success" },
          { name: executeStep, conclusion: "failure" },
        ],
      },
    ],
  ])
    assert.throws(() => priorSpend(env, history, receiptFor, () => jobs));
});

test("the real voice-full-booking-sim history (owner handoff mid-run plus a job-skipped and a step-skipped run) prices only the runs that actually called gcloud", () => {
  const env = {
    GITHUB_RUN_NUMBER: "9",
    GITHUB_RUN_ATTEMPT: "1",
    GITHUB_HEAD_REF: "claude2/voice-e2e-live-provider-001-dev-4",
  };
  const codexBranch = "codex/voice-e2e-live-provider-001-dev-4";
  const claude2Branch = "claude2/voice-e2e-live-provider-001-dev-4";
  const base = { attempt: 1, status: "completed", event: "pull_request" };
  const history = [
    {
      ...base,
      number: 1,
      databaseId: 49442290474,
      headSha: "15b9c0f333cf2a15ba082cc9872790b0b3fc7128",
      headBranch: codexBranch,
      conclusion: "failure",
    },
    {
      ...base,
      number: 2,
      databaseId: 49445262508,
      headSha: "02efbbe6df537bee06421b4052ecfeb580c511e8",
      headBranch: codexBranch,
      conclusion: "failure",
    },
    {
      ...base,
      number: 3,
      databaseId: 49450363819,
      headSha: "b489f69a8e170be4912ff79276d69da479a2fa6a",
      headBranch: codexBranch,
      conclusion: "failure",
    },
    {
      ...base,
      number: 4,
      databaseId: 49520633316,
      headSha: "5c47e8f1820e49e7547274d8a216127bde0d5339",
      headBranch: codexBranch,
      conclusion: "failure",
    },
    {
      ...base,
      number: 5,
      databaseId: 49530499165,
      headSha: "cd53fc9c2362e7fab07ba340b0c69034ad4d7107",
      headBranch: codexBranch,
      conclusion: "failure",
    },
    {
      ...base,
      number: 6,
      databaseId: 49551311968,
      headSha: "67b48b43c60c03f5812c67f03bba98f2d043d86a",
      headBranch: codexBranch,
      conclusion: "failure",
    },
    {
      ...base,
      number: 7,
      databaseId: 49679720491,
      headSha: "9c2105d95be7de2b7354b593637523bfb7a5fe31",
      headBranch: claude2Branch,
      conclusion: "skipped",
    },
    {
      ...base,
      number: 8,
      databaseId: 49689432532,
      headSha: "7466417ce11ed12e8c9b0367bb2f4a77e3d192ef",
      headBranch: claude2Branch,
      conclusion: "failure",
    },
  ];
  const receiptedRuns = new Set([2, 3, 4, 5, 6]);
  const receiptFor = (run) => {
    if (!receiptedRuns.has(run.number)) return null;
    const billed = run.number === 2;
    return {
      sim_channel: "full_booking",
      run_id: String(run.databaseId),
      candidate_sha: run.headSha,
      stage: "finished",
      calls: DEV4_CASES.map((scenario, i) => ({
        ...profile,
        scenario,
        candidate_sha: run.headSha,
        geo_micros: billed && i === 0 ? 55 : 0,
        connections: billed && i === 0 ? 1 : 0,
        usage:
          billed && i === 0
            ? [
                {
                  socket: 1,
                  ...usageSample({
                    promptTokenCount: 100,
                    totalTokenCount: 120,
                  }),
                },
              ]
            : [],
      })),
    };
  };
  const jobName = "B01 and refusal (ARI loopback, Vertex and private PostGIS)";
  const createStep = "Create a private one-task job from the image digest";
  const executeStep = "Run both calls without retry";
  const jobsFor = (run) => {
    if (run.number === 7)
      return [{ name: jobName, conclusion: "skipped", steps: [] }];
    if (run.number === 8)
      return [
        {
          name: jobName,
          conclusion: "failure",
          steps: [
            {
              name: "Check immutable head, approved target and cumulative budget before authentication",
              conclusion: "failure",
            },
            { name: createStep, conclusion: "skipped" },
            { name: executeStep, conclusion: "skipped" },
          ],
        },
      ];
    assert.fail("jobsFor should only be consulted for runs without a receipt");
  };
  assert.equal(priorSpend(env, history, receiptFor, jobsFor), 595);
  // Run 7's job data alone no longer shows the whole-job skip.
  assert.throws(() =>
    priorSpend(env, history, receiptFor, (run) =>
      run.number === 7 ? [] : jobsFor(run),
    ),
  );
  // Run 8's execute step is missing from the job data entirely.
  assert.throws(() =>
    priorSpend(env, history, receiptFor, (run) =>
      run.number === 8
        ? [
            {
              name: jobName,
              conclusion: "failure",
              steps: [{ name: createStep, conclusion: "skipped" }],
            },
          ]
        : jobsFor(run),
    ),
  );
  // The job API call itself failed for run 7 (no data to prove zero cost).
  assert.throws(() =>
    priorSpend(env, history, receiptFor, (run) =>
      run.number === 7 ? null : jobsFor(run),
    ),
  );
  // Same 8 runs, but the current branch's task suffix no longer matches.
  assert.throws(() =>
    priorSpend(
      { ...env, GITHUB_HEAD_REF: "claude2/other-task" },
      history,
      receiptFor,
      jobsFor,
    ),
  );
});

// Exactly what GitHub returned for runs 1 to 32, and the preserved receipts.
const github = JSON.parse(
  readFileSync(new URL("receipts/github-history.json", import.meta.url)),
);
const run33 = {
  GITHUB_RUN_NUMBER: "33",
  GITHUB_RUN_ATTEMPT: "1",
  GITHUB_HEAD_REF: "claude2/voice-e2e-live-provider-001-dev-4",
  GITHUB_REPOSITORY: "owner/repository",
};
const unbilled = [1, 7, 8, 12, 19, 22, 24, 25];
const receipted = github.runs
  .map((run) => run.number)
  .filter((number) => !unbilled.includes(number));
const original = (run) =>
  gunzipSync(
    readFileSync(
      new URL(`receipts/${run.databaseId}.json.gz`, import.meta.url),
    ),
  );
const live = (run) => (unbilled.includes(run.number) ? null : original(run));
const jobsOf = (run) => github.jobs[run.number] ?? null;
const expired = () => null;
const edit = (number, change) =>
  github.runs.map((run) => (run.number === number ? change(run) : run));

test("run 33 prices the real history at US$4.493165 whether its artifacts are live or all expired", () => {
  assert.equal(github.runs.length, 32);
  assert.equal(priceHistory(run33, github.runs, live, jobsOf), 4_493_165);
  assert.equal(priceHistory(run33, github.runs, expired, jobsOf), 4_493_165);
  // A live receipt decides alone. The preserved copy is not even read.
  assert.equal(
    priceHistory(run33, github.runs, live, jobsOf, () =>
      assert.fail("a live receipt must not consult the copy"),
    ),
    4_493_165,
  );
  // Exactly the receipted runs need a copy once everything has expired.
  const read = [];
  priceHistory(run33, github.runs, expired, jobsOf, (run) => {
    read.push(run.number);
    return original(run);
  });
  assert.deepEqual(read, receipted);
  // Any other run number or branch must bring its own evidence.
  for (const [number, runs] of [
    ["32", github.runs.slice(0, 31)],
    ["34", [...github.runs, { ...github.runs[31], number: 33 }]],
  ])
    assert.throws(() =>
      priceHistory(
        { ...run33, GITHUB_RUN_NUMBER: number },
        runs,
        expired,
        jobsOf,
      ),
    );
  assert.throws(() =>
    priceHistory(
      {
        ...run33,
        GITHUB_HEAD_REF: "codex/voice-e2e-live-provider-001-dev-4",
      },
      github.runs,
      expired,
      jobsOf,
    ),
  );
});

test("run 33 rejects any altered, swapped, missing or unexpected receipt, live or preserved", () => {
  const reject = (receiptFor, savedFor, runs = github.runs, jobs = jobsOf) =>
    assert.throws(
      () => priceHistory(run33, runs, receiptFor, jobs, savedFor),
      /budget_(receipt|history)_invalid/,
    );
  for (const number of receipted) {
    const at = (value, otherwise) => (run) =>
      run.number === number ? value(run) : otherwise(run);
    const reformatted = (run) => JSON.stringify(JSON.parse(original(run)));
    const cheaper = (run) => {
      const receipt = JSON.parse(original(run));
      receipt.calls = receipt.calls.slice(1);
      return JSON.stringify(receipt);
    };
    const swapped = () =>
      original(github.runs[receipted.find((other) => other !== number) - 1]);
    for (const altered of [reformatted, cheaper, swapped]) {
      // An intact copy never rescues a live receipt that does not match.
      reject(at(altered, live), original);
      reject(expired, at(altered, original));
    }
    reject(expired, at(expired, original));
    // Job data showing execution is never enough without the receipt.
    reject(expired, at(expired, original), github.runs, () => [
      { ...github.jobs[7][0] },
    ]);
  }
  for (const number of unbilled) {
    // A receipt that should not exist, or no proof that nothing was created.
    reject(
      (run) => (run.number === number ? original(github.runs[1]) : live(run)),
      original,
    );
    for (const jobs of [
      null,
      [],
      github.jobs[8].map((job) => ({
        ...job,
        steps: job.steps.map((step) => ({ ...step, conclusion: "success" })),
      })),
    ])
      reject(expired, original, github.runs, (run) =>
        run.number === number ? jobs : jobsOf(run),
      );
  }
});

test("run 33 rejects a history with any run missing, extra, repeated or different", () => {
  const reject = (runs) =>
    assert.throws(
      () => priceHistory(run33, runs, expired, jobsOf),
      /budget_history_(invalid|missing)/,
    );
  for (const { number } of github.runs) {
    const without = github.runs.filter((run) => run.number !== number);
    const run = github.runs[number - 1];
    reject(without);
    reject([...github.runs, run]);
    reject([...without, github.runs[number % 32]]);
    for (const change of [
      { databaseId: run.databaseId + 1 },
      { headSha: "d".repeat(40) },
      { headBranch: "gemini2/voice-e2e-live-provider-001-dev-4" },
      { headBranch: "claude2/other-task" },
      { conclusion: "cancelled" },
      { attempt: 2 },
      { status: "in_progress" },
      { event: "workflow_dispatch" },
    ])
      reject(edit(number, (value) => ({ ...value, ...change })));
  }
  reject([...github.runs, { ...github.runs[27], number: 0 }]);
});

test("the history gate treats an artifact as expired only when GitHub's own list says so", (t) => {
  const root = mkdtempSync(join(tmpdir(), "voice-history-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  t.mock.method(Atomics, "wait", () => "timed-out");
  const env = { ...run33, RUNNER_TEMP: root };
  const byId = new Map(github.runs.map((run) => [run.databaseId, run]));
  const nameOf = (run) => `full-booking-${run.databaseId}-${run.headSha}`;
  const lively = new Set([15, 16, 17, 18, 20, 21, 23, 26]);
  const peer = ({ listed, artifacts, download, flaky } = {}) => {
    const calls = [];
    const failed = new Set();
    const gh = (...args) => {
      calls.push(args);
      // The download directory differs on every attempt.
      const key = args.slice(0, 3).join(" ");
      if (flaky && !failed.has(key)) {
        failed.add(key);
        throw Error("synthetic outage");
      }
      if (args[0] === "run" && args[1] === "list")
        return JSON.stringify(github.runs);
      if (args[0] === "run" && args[1] === "download") {
        const run = byId.get(Number(args[2]));
        assert.equal(args[4], nameOf(run));
        if (download) return download(run, args[6]);
        writeFileSync(join(args[6], "receipt.json"), original(run));
        return "";
      }
      assert.equal(args[0], "api");
      const [, id, kind] =
        /^repos\/owner\/repository\/actions\/runs\/(\d+)\/(artifacts|jobs)/.exec(
          args[1],
        );
      const run = byId.get(Number(id));
      if (kind === "jobs") return JSON.stringify({ jobs: jobsOf(run) });
      const list =
        artifacts?.(run) ??
        ((listed ?? lively).has(run.number)
          ? [{ name: nameOf(run), expired: false }]
          : []);
      return JSON.stringify({ total_count: list.length, artifacts: list });
    };
    return { gh, calls };
  };
  const downloads = ({ calls }) =>
    calls.filter((args) => args[1] === "download").length;
  const today = peer();
  assert.equal(checkHistory(env, today.gh), 4_493_165);
  assert.equal(downloads(today), 8);
  const later = peer({ listed: new Set() });
  assert.equal(checkHistory(env, later.gh), 4_493_165);
  assert.equal(downloads(later), 0);
  const flagged = peer({
    artifacts: (run) =>
      receipted.includes(run.number)
        ? [{ name: nameOf(run), expired: true }]
        : [],
  });
  assert.equal(checkHistory(env, flagged.gh), 4_493_165);
  assert.equal(downloads(flagged), 0);
  // One failure per request recovers. A lasting one is not expiry.
  assert.equal(checkHistory(env, peer({ flaky: true }).gh), 4_493_165);
  const refuse = () => {
    throw Error("synthetic outage");
  };
  for (const bad of [
    { download: refuse },
    { download: (_run, dir) => writeFileSync(join(dir, "receipt.json"), "{}") },
    { download: () => "" },
    { artifacts: refuse },
    { artifacts: () => [{ name: "unexpected", expired: false }] },
    {
      artifacts: (run) => [
        { name: nameOf(run), expired: false },
        { name: nameOf(run), expired: false },
      ],
    },
  ])
    assert.throws(() => checkHistory(env, peer(bad).gh));
});

test("a receipt stuck at synthesis or caller_check before any call counts as zero spend only when calls are empty and the budget gate's own figures match history, otherwise it fails closed", () => {
  const base = {
    attempt: 1,
    status: "completed",
    event: "pull_request",
    headBranch: "claude2/task",
    conclusion: "failure",
  };
  const paid = {
    ...base,
    number: 1,
    databaseId: 1,
    headSha: "a".repeat(40),
  };
  const billedCall = {
    ...profile,
    scenario: DEV4_CASES[0],
    candidate_sha: paid.headSha,
    geo_micros: 55,
    connections: 1,
    usage: [
      {
        socket: 1,
        ...usageSample({ promptTokenCount: 100, totalTokenCount: 120 }),
      },
    ],
  };
  const freeCall = {
    ...profile,
    scenario: DEV4_CASES[1],
    candidate_sha: paid.headSha,
    geo_micros: 0,
    connections: 0,
    usage: [],
  };
  const paidMicros =
    callCost(billedCall).cost_micros + callCost(freeCall).cost_micros;
  const paidReceipt = {
    sim_channel: "full_booking",
    run_id: String(paid.databaseId),
    candidate_sha: paid.headSha,
    stage: "finished",
    calls: [billedCall, freeCall],
  };
  const stopped = {
    ...base,
    number: 2,
    databaseId: 2,
    headSha: "b".repeat(40),
  };
  const history = [paid, stopped];
  const env = {
    GITHUB_RUN_NUMBER: "3",
    GITHUB_RUN_ATTEMPT: "1",
    GITHUB_HEAD_REF: "claude2/task",
  };
  const zeroSpend = (stage) => ({
    sim_channel: "full_booking",
    run_id: String(stopped.databaseId),
    candidate_sha: stopped.headSha,
    stage,
    calls: [],
    run_micros: 0,
    prior_micros: paidMicros,
    cumulative_micros: paidMicros,
  });
  const receiptFor = (stoppedReceipt) => (r) =>
    r === paid ? paidReceipt : stoppedReceipt;
  for (const stage of ["synthesis", "caller_check"])
    assert.equal(
      priorSpend(env, history, receiptFor(zeroSpend(stage))),
      paidMicros,
    );
  for (const bad of [
    { calls: [freeCall] },
    { run_micros: 1 },
    { run_micros: null },
    { cumulative_micros: paidMicros + 1 },
    { prior_micros: paidMicros - 1, cumulative_micros: paidMicros - 1 },
    { stage: "calls" },
    { stage: "budget_stop" },
    { stage: "authorization" },
  ])
    assert.throws(() =>
      priorSpend(
        env,
        history,
        receiptFor({ ...zeroSpend("synthesis"), ...bad }),
      ),
    );
});

test("RTP identity covers headers, WAV identity covers decoded audio and detects packet loss", () => {
  const a = capture(),
    b = capture();
  const pkt = (n) =>
    encodeRtpPacket({
      sequenceNumber: n,
      timestamp: n * 160,
      ssrc: 4,
      payload: Buffer.alloc(160, 55),
    });
  a.append(pkt(1));
  b.append(pkt(2));
  assert.notEqual(a.summary().rtp_sha256, b.summary().rtp_sha256);
  assert.equal(a.summary().wav_sha256, b.summary().wav_sha256);
  a.append(pkt(3));
  assert.equal(a.summary().lost, true);
  assert.equal(a.summary().audible, 2);
});

test("a burst of 1246 readback packets still takes 24.92 seconds to play before either answer", (t) => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const rx = capture();
  for (let i = 0; i < 1246; i++)
    rx.append(
      encodeRtpPacket({
        sequenceNumber: i,
        timestamp: i * 160,
        ssrc: 4,
        payload: Buffer.alloc(160, 55),
      }),
    );
  for (const [scenario, answer] of [
    ["B01", "confirm"],
    ["B01-reject", "reject"],
  ]) {
    const choose = () =>
      nextTurn({ ...pending, scenario, drained: rx.drained });
    now = 24919;
    assert.equal(choose(), null);
    now = 24920;
    assert.equal(choose(), answer);
  }
});

test("offline Maps boundary feeds the real Google adapter and rejects unrelated queries", async () => {
  const fixture = {
    pickup: { lat: 24.92, lng: 121.23 },
    dropoff: { lat: 24.921, lng: 121.231 },
  };
  const config = new configs.GeoProviderConfigService({
    DRTS_ENV: "development",
    MAP_PROVIDER_MODE: "external",
    MAP_PROVIDER_NAME: "google",
    GOOGLE_MAPS_GEOCODING_API_KEY: "synthetic",
    GOOGLE_MAPS_ROUTES_API_KEY: "synthetic",
    GOOGLE_MAPS_DESTINATIONS_ENABLED: "false",
  });
  const adapter = new geo.GoogleGeoProvider(
    async (url) => Response.json(geocode(new URL(url).searchParams, fixture)),
    {
      GOOGLE_MAPS_GEOCODING_API_KEY: "synthetic",
      GOOGLE_MAPS_DESTINATIONS_ENABLED: "false",
    },
  );
  assert.equal((await adapter.search({ q: "別的地方" })).candidates.length, 0);
  const resolver = new locations.VoiceLocationService(
    new services.GeoService(adapter, config),
  );
  assert.equal(
    (await adapter.search({ q: "中央路200號" })).candidates.length,
    0,
  );
  for (const [q, role] of [
    ["中山路一百號", "pickup"],
    ["中央路20號", "dropoff"],
  ]) {
    const [candidate] = (await adapter.search({ q })).candidates;
    const { address } = await adapter.resolve({
      placeId: candidate.placeId,
      addressText: q,
    });
    assert.equal(address.placeId, "audio-" + role);
    assert.equal(address.lat, fixture[role].lat);
    assert.equal(address.geocodeConfidence, "exact");
    // Only the store is in-memory in this unit probe. Require an actual
    // selection and an eligible snapshot from the production resolver.
    let task;
    const store = {
      findLocationTaskByRef: async (ref) =>
        task?.locationTaskRef === ref ? task : null,
      upsertLocationTask: async (input) =>
        (task = {
          ...input,
          resolutionVersion: (task?.resolutionVersion ?? 0) + 1,
        }),
    };
    const resolve = (input) =>
      resolver.executeConversationalResolve({
        voiceSessionId: "unit",
        store,
        input,
      });
    const search = await resolve({
      mode: "search",
      field: role,
      description: q,
    });
    assert.equal(search.outcome, "needs_input");
    const select = {
      mode: "select",
      field: role,
      location_task_ref: search.data.location_task_ref,
      expected_resolution_version: search.data.resolution_version,
      candidate_ref: search.data.candidates[0].candidate_ref,
    };
    assert.equal(
      (await resolve({ ...select, candidate_ref: "wrong" })).outcome,
      "rejected",
    );
    const chosen = await resolve(select);
    assert.equal(chosen.outcome, "ok");
    assert.equal(chosen.data.operational_status, "eligible");
    assert.equal(task.resolvedLocation.address.placeId, address.placeId);
  }
});

test("session projections exclude free text, identifiers and exception content", () => {
  const secret = "private caller utterance";
  const summary = db.publicState({
    ...pending.session,
    transcript: secret,
    raw: secret,
  });
  assert.ok(!JSON.stringify(summary).includes(secret));
  assert.equal(summary.session_sha256.length, 64);
  assert.ok(
    !formatSafeStructuredLog({ nested: { transcript: secret } }).includes(
      secret,
    ),
  );
});

test("only a successful decision arriving after caller speech can bind to this playback", async () => {
  const requestId = "00000000-0000-4000-8000-000000000001";
  const evidence = {
    requestId,
    providerCallId: "confirmation_" + requestId,
    providerResponseId: "response",
    providerItemId: "item",
    sourceUtteranceRef: "private-utterance",
    callerLegId: "session",
    confirmationId: "ticket",
    startedAfterPlaybackSeq: 42,
    playbackGeneration: 1,
    echoFiltered: true,
  };
  // In-process HTTP boundary only. No network, model, worker or tool execution.
  async function observe({
    replaced = false,
    spoken = true,
    branch = "confirm",
    decision = branch,
    outcome = "ok",
    proposal = "private-proposal",
    change = {},
    context = {},
  } = {}) {
    const live = {
      now: () => 77,
      answer: {
        armed: pending.armed,
        branch,
        proposalRef: "private-proposal",
        hasSpoken: () => spoken,
      },
    };
    const report = {
      ...apiArgs.report,
      api: [],
      failures: [],
      diagnostics: { codes: [] },
    };
    const core = createApiObserverCore(
      ingressOptions(live, report, async () => {
        // By response time the caller may have spoken even for an early request.
        spoken = true;
        if (replaced)
          live.answer = { ...live.answer, armed: { ...pending.armed } };
        return Response.json(
          {
            data: {
              outcome,
              ...(outcome === "rejected"
                ? {
                    error_code: "CONFIRMATION_SOURCE_AMBIGUOUS",
                    error_message: "private-details",
                  }
                : {}),
            },
          },
          {
            status: 201,
            headers: { "x-drts-candidate-sha": report.candidate_sha },
          },
        );
      }),
    );
    await core.handleRequest({
      url: "/callcenter/voice/sessions/session/tool-executions",
      method: "POST",
      body: JSON.stringify({
        toolCall: {
          name: "respond_to_confirmation",
          args: { proposal_ref: proposal, decision },
        },
        trustedContext: apiClient.buildTrustedExecutionContext({
          voiceSessionId: "session",
          resourceScopeId: "scope",
          sessionVersion: 1,
          routeProfileVersion: 1,
          leaseEpoch: 1,
          providerCallId: evidence.providerCallId,
          providerResponseId: evidence.providerResponseId,
          sourceUtteranceRefs: [evidence.sourceUtteranceRef],
          confirmationUtterance: { ...evidence, ...change },
          ...context,
        }),
      }),
    });
    assert.equal(report.api.length, 1);
    assert.equal(report.api[0].tool_name, "respond_to_confirmation");
    assert.equal(report.api[0].status_code, 201);
    assert.equal(
      report.api[0].error_code,
      outcome === "rejected" ? "CONFIRMATION_SOURCE_AMBIGUOUS" : undefined,
    );
    assert.equal(report.api[0].outcome, outcome);
    assert.doesNotMatch(
      formatSafeStructuredLog(report),
      /private-|confirmation_0000/,
    );
    if (live.decision)
      assert.equal(live.decision.callHash, report.api[0].call_id_sha256);
    [observed] = report.diagnostics.decisions;
    return live.decision;
  }
  let observed;
  const bound = await observe();
  assert.equal(bound.role, "confirmation");
  assert.deepEqual(bound.sourceUtteranceRefs, ["private-utterance"]);
  assert.deepEqual(observed, {
    ms: 77,
    role: "confirmation",
    decision: "confirm",
    attested: true,
    source_count: 1,
    status: 201,
    outcome: "ok",
    error_code: null,
  });
  // The worker lowered the model's confirm. It is recorded, never credited.
  assert.equal(
    await observe({
      decision: "unclear",
      context: { confirmationUtterance: undefined },
    }),
    undefined,
  );
  assert.equal(observed.decision, "unclear");
  assert.equal(observed.attested, false);
  await observe({ outcome: "rejected" });
  assert.equal(observed.error_code, "CONFIRMATION_SOURCE_AMBIGUOUS");
  const isolatedRejection = await observe({
    branch: "reject",
    context: { confirmationUtterance: undefined, sourceUtteranceRefs: [] },
  });
  assert.equal(isolatedRejection.role, "confirmation");
  const main = {
    providerCallId: "1:main",
    confirmationUtterance: undefined,
    sourceUtteranceRefs: [],
  };
  assert.equal(
    (await observe({ branch: "reject", context: main })).role,
    "dialogue",
  );
  // The worker takes back a summary it could not play. Nobody refused it.
  const withdrawn = { ...main, providerCallId: "readback_withdrawn_unit" };
  assert.equal(
    await observe({ branch: "reject", context: withdrawn }),
    undefined,
  );
  assert.equal(observed.role, "worker");
  // It looks up a confirm whose reply was lost. Nobody answered anything.
  const lookup = { ...main, providerCallId: "receipt_unit" };
  assert.equal(
    await observe({ decision: "unclear", context: lookup }),
    undefined,
  );
  assert.equal(observed.role, "worker");
  for (const bad of [
    { replaced: true },
    { spoken: false },
    { spoken: false, branch: "reject", context: main },
    { outcome: "rejected" },
    { decision: "reject" },
    { proposal: "other" },
    { context: main },
    { context: { voiceSessionId: "other" } },
    { context: { sourceUtteranceRefs: ["other"] } },
    { change: { echoFiltered: false } },
    { change: { confirmationId: "other" } },
    { change: { startedAfterPlaybackSeq: 41 } },
    { change: { playbackGeneration: 2 } },
  ])
    assert.equal(await observe(bad), undefined);
});

test("the ingress keeps who asked for a human and the summary's text, and only the former is reported", async () => {
  const live = { now: () => 5 };
  const report = { ...apiArgs.report, api: [], failures: [], diagnostics: {} };
  const replies = [];
  const core = createApiObserverCore(
    ingressOptions(live, report, async () =>
      Response.json(
        { data: replies.shift() },
        {
          status: 201,
          headers: { "x-drts-candidate-sha": report.candidate_sha },
        },
      ),
    ),
  );
  const run = (name, args, providerCallId, reply) => {
    replies.push(reply);
    return core.handleRequest({
      url: "/callcenter/voice/sessions/session/tool-executions",
      method: "POST",
      body: JSON.stringify({
        toolCall: { name, args },
        trustedContext: { providerCallId },
      }),
    });
  };
  await run("present_confirmation", { proposal_ref: "p" }, "1:a", {
    outcome: "ok",
    data: { authoritative_readback: privateMarker },
  });
  assert.equal(live.summary, privateMarker);
  const human = { reason_summary: privateMarker, customer_goal: "unit" };
  for (const [id, outcome] of [
    ["1:b", "rejected"],
    ["handoff_readback_unit", "ok"],
    ["handoff_silence_unit", privateMarker],
    ["provider_lost_unit", "unavailable"],
  ])
    await run("request_handoff", human, id, { outcome });
  assert.deepEqual(report.diagnostics.handoff_requests, [
    { ms: 5, by: "model", outcome: "rejected" },
    { ms: 5, by: "handoff_readback", outcome: "ok" },
    { ms: 5, by: "handoff_silence", outcome: null },
    { ms: 5, by: "provider_lost", outcome: "unavailable" },
  ]);
  assert(!JSON.stringify(report.diagnostics).includes(privateMarker));
});

test("offered passes the original playback epoch and utterance to the D1 reader before checking order ownership", async () => {
  // Only the PG rows are synthetic. Stop at the real authorization check
  // by deliberately returning no receipt, grant or order link.
  const fixture = {
    runId: "run",
    scopeId: "scope",
    brandId: "brand",
    providerAccountId: "provider",
    lineBindingId: "line",
    routeProfileId: "route",
    routeProfileVersion: 1,
  };
  const now = new Date();
  const future = new Date(Date.now() + 180_000).toISOString();
  const slot = {
    created_at: now,
    updated_at: now,
    expires_at: future,
    voice_session_id: "session",
    call_id: "call",
    resource_scope_id: "scope",
    scope_id: "scope",
    brand_id: "brand",
    provider_account_id: "provider",
    line_binding_id: "line",
    route_profile_id: "route",
    route_profile_version: 1,
    intent_id: "intent",
    task_ref: "task",
    operation_ref: "op",
    proposal_ref: "ref",
    confirmation_id: "ticket",
    proposal_id: "proposal",
    proposal_version: 1,
    proposal_current: true,
    confirmation_purpose: "create_booking",
    effect: "create_booking",
    input_epoch: 0,
    readback_playback_id: "play",
    playback_generation: 1,
    armed_after_playback_seq: "42",
    timing: "on_demand",
    route_matches: true,
  };
  const proposal = {
    ...slot,
    status: "awaiting_confirmation",
    payload: {},
    payload_hash: "digest",
    readback_version: "v1",
    authoritative_readback: "synthetic",
    policy_version: "policy",
  };
  const confirmation = {
    ...slot,
    state: "consumed",
    decision: "confirm",
    action: slot.effect,
    confirmation_method: "speech_llm",
    confirmed_at: now,
    snapshot_hash: "digest",
    draft_version: 1,
    source_utterance_refs: ["utterance"],
    evidence: {
      proposalRef: "ref",
      proposalVersion: 1,
      effect: slot.effect,
      readbackVersion: "v1",
      authoritativeReadback: "synthetic",
      armedAtInputEpoch: 0,
    },
  };
  const rows = {
    session: slot,
    line_binding: { ...slot, enabled: true },
    resource_scope: { ...slot, status: "active" },
    phase1_service_products: {
      record: { serviceProductId: "product", updatedAt: "2026-01-02" },
    },
    runtime_profile_service_product_policies: {
      record: {
        runtimeProfileCode: "ordinary_taxi",
        serviceProductCode: "taxi_realtime",
        updatedAt: "2026-01-01",
      },
    },
    intent: {
      ...slot,
      current_draft_version: 1,
      action: "create_owned_order",
      status: "committed",
      bound_order_id: "order",
      target_resource_ref: "order",
    },
    proposal,
    confirmation,
  };
  const database = {
    isEnabled: () => true,
    withTransaction: (read) => read(database),
    async query(sql) {
      const row = rows[/FROM (?:voice|ops)\.(\w+)/.exec(sql)?.[1]];
      return { rows: row ? [structuredClone(row)] : [] };
    },
  };
  const run = { database, runId: fixture.runId };
  const waiting = {
    ...slot,
    active_confirmation_id: "ticket",
    state: "awaiting_answer",
  };
  const pinned = await db.capturePresentation(run, waiting, pending.armed);
  assert.equal(pinned.armedAtInputEpoch, 0);
  assert.deepEqual(pinned.catalog, {
    runtimePolicyUpdatedAt: "2026-01-01",
    serviceProductUpdatedAt: "2026-01-02",
  });
  for (const table of [
    "phase1_service_products",
    "runtime_profile_service_product_policies",
  ]) {
    const kept = rows[table];
    delete rows[table];
    await assert.rejects(
      db.capturePresentation(run, waiting, pending.armed),
      /unbound_catalog/,
    );
    rows[table] = kept;
  }
  await assert.rejects(
    db.capturePresentation(
      run,
      { ...waiting, input_epoch: null },
      pending.armed,
    ),
    /unbound_readback/,
  );
  await assert.rejects(
    db.capturePresentation(
      run,
      { ...waiting, proposal_id: "other" },
      pending.armed,
    ),
    /unbound_proposal/,
  );
  proposal.status = "consumed";
  const presentation = {
    ...pinned,
    principalId: "voice-media-worker",
    sourceUtteranceRefs: ["utterance"],
  };
  const read = (change) =>
    db.offered(
      run,
      fixture,
      { ...slot, order_id: "order", job_id: "job" },
      { ...presentation, ...change },
      {
        voiceSessionId: "session",
        pbxCarrierLegId: "leg",
        endedAt: now.toISOString(),
        endMs: 1000,
      },
    );
  await assert.rejects(read(), { code: "VOICE_RESOURCE_NOT_ACCESSIBLE" });
  await assert.rejects(
    read({ armedAtInputEpoch: 1 }),
    /durable confirmation evidence/,
  );
  for (const change of [
    { playbackGeneration: 2 },
    { playbackSequence: 43 },
    { sourceUtteranceRefs: ["other"] },
    { playbackId: "stale" },
  ])
    await assert.rejects(read(change), /differs from the presented proposal/);
});

test("no booking, unlinked dispatch and silence can never pass", () => {
  const names = [
    "resolve_location",
    "prepare_booking",
    "present_confirmation",
    "respond_to_confirmation",
  ];
  const counts = {
    orders: 1,
    jobs: 1,
    assignments: 1,
    tasks: 1,
    dispatch: 1,
    receipts: 1,
    consumed: 1,
  };
  const ids = {
    confirmation_sha256: "ticket-hash",
    proposal_sha256: "proposal-hash",
  };
  const confirmation = {
    tool: "respond_to_confirmation",
    role: "confirmation",
    socket: 2,
    decision: "confirm",
    accepted: true,
  };
  const r = {
    scenario: "B01",
    turns: [{}, { branch: "confirm", after_rx_packets: 6 }],
    tx: { audible: 5 },
    rx: { audible: 6, packets: 7 },
    invite: 200,
    bye: 200,
    forwarded: 7,
    booking: ids,
    session: { session_sha256: "s" },
    protocol_observed: true,
    playback: { ...ids, received_frames: 6 },
    decision: { role: "confirmation", source_count: 1 },
    answers: { given: 1, handoffs: 0, handoffs_unavailable: 0 },
    final_session: { handoff_queued: false },
    connections: 2,
    diagnostics: {
      connections_by_role: { dialogue: 1, confirmation: 1 },
      tool_calls: [confirmation],
      location_calls: [
        {
          tool: "prepare_booking",
          pickup_ref_selected: true,
          dropoff_ref_selected: true,
          succeeded: true,
        },
      ],
    },
    recording: { verified: true },
    settlement: {
      recording: "completed",
      dispatch: "completed",
      order_bound: true,
    },
    consent: { connections: 1, usage: [] },
    collector_errors: 0,
    usage: [{}],
    tools: names.map((toolName) => ({ kind: "tool_call", toolName })),
    api: [
      { kind: "pbx_admission", status_code: 201 },
      ...names.map((tool_name) => ({
        tool_name,
        outcome: "ok",
        session_sha256: "s",
      })),
    ],
    counts,
  };
  assert.equal(verdict(r), true);
  // Each stop was selected, by the model or by the server for it.
  const [prepared] = r.diagnostics.location_calls;
  const selection = (change, search = "ok") =>
    verdict({
      ...r,
      api: r.api.map((e) =>
        e.tool_name === "resolve_location" ? { ...e, outcome: search } : e,
      ),
      diagnostics: {
        ...r.diagnostics,
        location_calls: [{ ...prepared, ...change }],
      },
    });
  for (const stop of ["pickup", "dropoff"]) {
    const missed = { [stop + "_ref_selected"]: false };
    const byServer = { ...missed, [stop + "_selected_by_server"]: true };
    assert.equal(selection(missed), false);
    assert.equal(selection(byServer), true);
    assert.equal(selection({ ...byServer, succeeded: false }), false);
  }
  // As in run 26: two searches, no select. The server completes both stops.
  const missed = { pickup_ref_selected: false, dropoff_ref_selected: false };
  const completed = {
    ...missed,
    pickup_selected_by_server: true,
    dropoff_selected_by_server: true,
  };
  assert.equal(selection(completed, "needs_input"), true);
  assert.equal(selection(missed, "needs_input"), false);
  for (const outcome of ["rejected", "unavailable", null])
    assert.equal(selection(completed, outcome), false);
  for (const name of names.slice(1)) {
    const api = r.api.map((e) =>
      e.tool_name === name ? { ...e, outcome: "needs_input" } : e,
    );
    assert.equal(verdict({ ...r, api }), false);
  }
  // The same answer again, settled by the judgment of the last one.
  const again = {
    turns: [
      {},
      { branch: "confirm", after_rx_packets: 3 },
      { branch: "confirm", after_rx_packets: 6 },
    ],
    answers: { ...r.answers, given: 2 },
    connections: 3,
    diagnostics: {
      ...r.diagnostics,
      connections_by_role: { dialogue: 1, confirmation: 2 },
      tool_calls: [
        { ...confirmation, decision: "unclear" },
        { ...confirmation, socket: 3 },
      ],
    },
  };
  assert.equal(verdict({ ...r, ...again }), true);
  for (const change of [
    {
      turns: [
        {},
        { branch: "reject", after_rx_packets: 3 },
        { branch: "confirm", after_rx_packets: 6 },
      ],
    },
    { answers: { ...again.answers, given: 1 } },
    { answers: { ...again.answers, given: 2 + maxRepeatedAnswers } },
    { answers: { ...again.answers, handoffs: 1 } },
    { answers: { ...again.answers, handoffs_unavailable: 1 } },
    { final_session: { handoff_queued: true } },
    {
      diagnostics: {
        ...again.diagnostics,
        handoff_requests: [{ ms: 1, by: "handoff_silence", outcome: null }],
      },
    },
    { connections: 2 },
    {
      diagnostics: {
        ...again.diagnostics,
        tool_calls: [confirmation, { ...confirmation, decision: "unclear" }],
      },
    },
  ])
    assert.equal(verdict({ ...r, ...again, ...change }), false);
  for (const change of [
    { answers: undefined },
    { final_session: undefined },
    { booking: null },
    { booking: { ...ids, confirmation_sha256: "different" } },
    { booking: { ...ids, proposal_sha256: "different" } },
    { playback: { ...ids, received_frames: 7 } },
    { decision: null },
    { decision: { role: "confirmation", source_count: 0 } },
    { connections: 1 },
    {
      diagnostics: {
        ...r.diagnostics,
        connections_by_role: { dialogue: 2, confirmation: 0 },
      },
    },
    {
      diagnostics: {
        ...r.diagnostics,
        tool_calls: [{ ...confirmation, socket: 1 }],
      },
    },
    {
      diagnostics: {
        ...r.diagnostics,
        tool_calls: [{ ...confirmation, decision: "reject" }],
      },
    },
    { diagnostics: { ...r.diagnostics, location_calls: [] } },
    { counts: { ...counts, orders: 0 } },
    { tools: [] },
    { usage: [] },
    { playback: null },
    { bye: 0 },
    { rx: { audible: 0 } },
    { session: { session_sha256: "other" } },
    { recording: undefined },
    { recording: { verified: false } },
    { settlement: undefined },
    { settlement: { ...r.settlement, recording: "pending" } },
    { settlement: { ...r.settlement, dispatch: "failed" } },
    { settlement: { ...r.settlement, order_bound: false } },
    { consent: { connections: 2, usage: [] } },
  ])
    assert.equal(verdict({ ...r, ...change }), false);
  const refusal = {
    ...r,
    scenario: "B01-reject",
    decision: { role: "confirmation", source_count: 0 },
    diagnostics: {
      ...r.diagnostics,
      tool_calls: [{ ...confirmation, decision: "reject" }],
    },
    turns: [{}, { branch: "reject", after_rx_packets: 6 }],
    rejection: true,
    booking: null,
    settlement: { recording: "completed", dispatch: null, order_bound: null },
    counts: Object.fromEntries(Object.keys(counts).map((k) => [k, 0])),
  };
  assert.equal(verdict(refusal), true);
  // A refused call is recorded and stored like any other.
  assert.equal(verdict({ ...refusal, recording: { verified: false } }), false);
  assert.equal(
    verdict({
      ...refusal,
      settlement: { ...refusal.settlement, recording: "failed" },
    }),
    false,
  );
  // The worker also lets the dialogue itself take a refusal.
  const mainRejection = {
    ...refusal,
    decision: { role: "dialogue", source_count: 3 },
    answers: { ...refusal.answers, answers: [{ start_ms: 100 }] },
    diagnostics: {
      ...refusal.diagnostics,
      decisions: [
        { ms: 101, role: "dialogue", decision: "reject", outcome: "ok" },
      ],
      tool_calls: [
        { ...confirmation, decision: "reject", role: "dialogue", socket: 1 },
      ],
    },
  };
  assert.equal(verdict(mainRejection), true);
  // It may come before the worker opened a judgment of the answer.
  assert.equal(
    verdict({
      ...mainRejection,
      connections: 1,
      diagnostics: {
        ...mainRejection.diagnostics,
        connections_by_role: { dialogue: 1, confirmation: 0 },
      },
    }),
    true,
  );
  const [refused] = mainRejection.diagnostics.decisions;
  for (const decisions of [
    undefined,
    [],
    // Nothing the caller said can have caused an earlier one.
    [{ ...refused, ms: 99 }],
    [{ ...refused, ms: null }],
    [{ ...refused, role: "worker" }],
    [{ ...refused, decision: "unclear" }],
    [{ ...refused, outcome: "rejected" }],
  ])
    assert.equal(
      verdict({
        ...mainRejection,
        diagnostics: { ...mainRejection.diagnostics, decisions },
      }),
      false,
    );
  for (const change of [
    { answers: refusal.answers },
    { decision: { role: "worker", source_count: 0 } },
    { rejection: false },
    { counts: { ...refusal.counts, orders: 1 } },
    { recording: { verified: false } },
    { diagnostics: { ...mainRejection.diagnostics, tool_calls: [] } },
  ])
    assert.equal(verdict({ ...mainRejection, ...change }), false);
  // Only the isolated judgment can settle a consent.
  for (const decision of ["confirm", "reject"])
    assert.equal(
      verdict({
        ...r,
        decision: { role: "dialogue", source_count: 1 },
        answers: mainRejection.answers,
        diagnostics: {
          ...r.diagnostics,
          decisions: [{ ...refused, decision }],
          tool_calls: [{ ...confirmation, role: "dialogue", socket: 1 }],
        },
      }),
      false,
    );
  // Each decision must come from the connection it is attributed to.
  assert.equal(
    verdict({
      ...mainRejection,
      diagnostics: {
        ...mainRejection.diagnostics,
        tool_calls: [
          { ...confirmation, decision: "reject", role: "dialogue", socket: 2 },
        ],
      },
    }),
    false,
  );
  assert.equal(
    verdict({
      ...refusal,
      connections: 1,
      diagnostics: {
        ...refusal.diagnostics,
        connections_by_role: { dialogue: 1, confirmation: 0 },
        tool_calls: [{ ...confirmation, decision: "reject", socket: 1 }],
      },
    }),
    false,
  );
  assert.equal(
    verdict({ ...refusal, decision: mainRejection.decision }),
    false,
  );
  assert.equal(verdict({ ...refusal, diagnostics: r.diagnostics }), false);
  assert.equal(verdict({ ...mainRejection, decision: null }), false);
  assert.equal(verdict({ ...refusal, rejection: false }), false);
  for (const key in counts)
    assert.equal(
      verdict({ ...refusal, counts: { ...refusal.counts, [key]: 1 } }),
      false,
    );
});

test("bounded condition exits on abort", async () => {
  await assert.rejects(
    until(AbortSignal.timeout(15), () => false),
    { name: "AbortError" },
  );
});

test("production worker caches stage-one identity, admission placeholder cannot supply a caller", async () => {
  let requested = 0;
  const source = new clients.GoogleMetadataIdentityTokenSource({
    audience: "https://voice-api.invalid",
    fetchImpl: async () => {
      requested++;
      return new Response("unit-test");
    },
  });
  await source.getToken();
  await source.getToken();
  assert.equal(requested, 1);
  const repo = new sessions.VoiceSessionRepository({
    isEnabled: () => true,
    query: async () => ({ rows: [{ record: { callerPhone: "unknown" } }] }),
  });
  assert.equal(await repo.findAssertedCallerPhone("test"), null);
});

// What Vosk and SenseVoice wrote down.
const both = (text, other = text) => [text, other];
test("unrestricted recognition must identify the requested service, both roads and whole answers", () => {
  for (const [key, phrase] of Object.entries(phrases)) {
    assert.equal(intelligible(key, both(phrase)), true, key);
    for (const text of [" ", "", "其他需求"])
      assert.equal(intelligible(key, both(text)), false, key);
    // One of them alone, or something that is no text, is not enough.
    for (const heard of [phrase, [phrase], [phrase, null], undefined])
      assert.equal(intelligible(key, heard), false, key);
  }
  assert.ok(intelligible("request", both("我要 叫 一台 计程车")));
  assert.ok(!intelligible("request", both("查 一下 计程车")));
  assert.ok(!intelligible("route", both(phrases.pickup)));
  assert.ok(!intelligible("route", both(phrases.dropoff)));
  // For a long sentence the words that matter are the ones Vosk finds.
  assert.ok(!intelligible("dropoff", ["中央六二十号", phrases.dropoff]));
  assert.ok(!intelligible("toString", both("中央路")));
  // An answer that decides is the whole sentence for both, in either form of
  // its characters. These are what they really heard in unclear voices.
  assert.ok(intelligible("confirm", ["好 照 这样", "好，照这样。"]));
  assert.ok(intelligible("reject", ["不要 先 不用", "不要先不用。"]));
  assert.ok(intelligible("affirm", ["对 没错", "对，没错。"]));
  for (const [branch, unclear] of [
    ["confirm", ["照 这样", "好找这样", "好就这样", "好照这样啊", "号召这样"]],
    ["reject", ["明天 不用", "不要", "不用", "您您不用", "不要先不用了"]],
    ["affirm", ["没错", "对没说", "对没错啊"]],
  ])
    for (const text of unclear) {
      assert.ok(!intelligible(branch, both(text)), text);
      assert.ok(!intelligible(branch, [phrases[branch], text]), text);
      assert.ok(!intelligible(branch, [text, phrases[branch]]), text);
    }
  for (const one of Object.keys(phrases))
    for (const other of ["confirm", "reject", "affirm", "pardon"])
      if (one !== other)
        assert.ok(!intelligible(other, both(phrases[one])), one + other);
});

// A caller whose every sentence is clear at once, and what it was asked.
function clearCaller() {
  const asked = [];
  const cuts = [];
  return {
    asked,
    cuts,
    async say({ text, speaker, edges, speed }) {
      asked.push([text, speaker, edges, speed]);
      return Buffer.alloc(321, 9 + asked.length).toString("base64");
    },
    async cut(frames, text) {
      cuts.push([Buffer.concat(frames), text]);
      return Buffer.from("cut " + cuts.length);
    },
    async hear() {
      return both(asked.at(-1)[0]);
    },
  };
}
const everything = { A: Object.keys(phrases) };

test("each voice says its own sentences, Voice A decisive answers use fixed clips only, and answers are checked as the worker cuts them", async () => {
  const caller = clearCaller();
  const heard = [];
  const summary = {};
  const fixed = loadFixedClips(DEFAULT_FIXED_CLIPS_DIR);
  const fixedMainTextByPcmSha = new Map(
    [...fixed.clips.entries()]
      .filter(([branch]) =>
        branchPlaybackStates[branch].includes(
          WORKER_PLAYBACK_STATES.MAIN_DIALOGUE,
        ),
      )
      .map(([branch, { bytes }]) => [
        createHash("sha256")
          .update(ulawToPcm16Le(Buffer.concat(packetizeUlaw20ms(bytes))))
          .digest("hex"),
        phrases[branch],
      ]),
  );
  const { hear, cut } = caller;
  let currentText = null;
  caller.say = async ({ text, speaker, edges, speed }) => {
    currentText = text;
    caller.asked.push([text, speaker, edges, speed]);
    return Buffer.alloc(321, 9 + caller.asked.length).toString("base64");
  };
  caller.cut = async (frames, text) => {
    currentText = text;
    return cut(frames, text);
  };
  caller.hear = async (request) => {
    heard.push(request);
    const pcmSha = createHash("sha256")
      .update(Buffer.from(request.pcm, "base64"))
      .digest("hex");
    const text =
      request.rate === 8000 && fixedMainTextByPcmSha.has(pcmSha)
        ? fixedMainTextByPcmSha.get(pcmSha)
        : currentText;
    return both(text);
  };
  const plan = { ...everything, B: ["confirm", "reject"] };
  const clips = await checkClips(summary, plan, caller);
  const sentences = Object.entries(plan).flatMap(([voice, branches]) =>
    branches.map((branch) => [voice, branch]),
  );
  const liveSentences = sentences.filter(
    ([voice, branch]) => !(voice === "A" && decisiveAnswers.includes(branch)),
  );
  assert.deepEqual(
    caller.asked,
    liveSentences.map(([voice, branch]) => [
      phrases[branch],
      callerVoices[voice],
      branchPlaybackStates[branch].includes(
        WORKER_PLAYBACK_STATES.AWAITING_ANSWER,
      ),
      decisiveAnswers.includes(branch) ? 1 : 0.8,
    ]),
  );
  let cutIdx = 0;
  let liveIdx = 0;
  let heardIdx = 0;
  for (const [voice, branch] of sentences) {
    const { frames, sentSha256, wireSha256 } = clips[voice].get(branch);
    const wire = Buffer.concat(frames);
    if (voice === "A" && decisiveAnswers.includes(branch)) {
      const expectedWire = Buffer.concat(
        packetizeUlaw20ms(fixed.clips.get(branch).bytes),
      );
      assert.deepEqual(wire, expectedWire);
    } else {
      assert.deepEqual(
        wire,
        Buffer.concat([Buffer.alloc(321, 10 + liveIdx), Buffer.alloc(159, 255)]),
      );
      liveIdx++;
    }
    assert.equal(
      wireSha256,
      createHash("sha256").update(wire).digest("hex"),
    );
    const states = branchPlaybackStates[branch];
    if (states.includes(WORKER_PLAYBACK_STATES.AWAITING_ANSWER)) {
      assert.deepEqual(caller.cuts[cutIdx++], [wire, phrases[branch]]);
      const sent = Buffer.from("cut " + cutIdx);
      const { pcm, rate } = heard[heardIdx++];
      assert.deepEqual([Buffer.from(pcm, "base64"), rate], [sent, 16000]);
      const digest = createHash("sha256").update(sent).digest("hex");
      assert.equal(sentSha256, digest);
    } else {
      assert.equal(sentSha256, null);
    }
    if (states.includes(WORKER_PLAYBACK_STATES.MAIN_DIALOGUE)) {
      const { pcm, rate } = heard[heardIdx++];
      assert.deepEqual(
        [Buffer.from(pcm, "base64"), rate],
        [Buffer.from(ulawToPcm16Le(wire)), 8000],
      );
    }
  }
  assert.equal(heard.length, heardIdx);
  const { caller: receipt } = JSON.parse(formatSafeStructuredLog(summary));
  assert.deepEqual(Object.keys(receipt).sort(), [
    "fixed_clips_manifest_sha256",
    "model_sha256",
    "recognizers",
    "synthesizer",
    "voices",
    "voices_sha256",
  ]);
  assert.equal(receipt.fixed_clips_manifest_sha256, fixed.manifestSha256);
  for (const [voice, branches] of Object.entries(plan)) {
    assert.equal(receipt.voices[voice].speaker, callerVoices[voice]);
    assert.deepEqual(
      receipt.voices[voice].checks,
      Object.fromEntries(branches.map((name) => [name, true])),
    );
    assert.deepEqual(
      receipt.voices[voice].takes,
      Object.fromEntries(branches.map((name) => [name, 1])),
    );
    for (const branch of branches) {
      assert.equal(receipt.voices[voice].diagnostics[branch].length, 1);
      assert.equal(receipt.voices[voice].diagnostics[branch][0].take, 1);
      assert.equal(receipt.voices[voice].diagnostics[branch][0].vosk_ed, 0);
      assert.equal(receipt.voices[voice].diagnostics[branch][0].sense_ed, 0);
    }
  }
  // The image holds exactly the voice that is checked again at its start.
  const image = readFileSync(new URL("Containerfile", import.meta.url), "utf8");
  for (const digest of [receipt.model_sha256, receipt.voices_sha256])
    assert.equal(image.split(digest).length, 3);
});

test("an unclear sentence is tried again, at most three times (re-cutting fixed clips without resynthesis), and stops the job without its words", async () => {
  const fixed = loadFixedClips(DEFAULT_FIXED_CLIPS_DIR);
  const liveCount = Object.keys(phrases).filter(
    (b) => !decisiveAnswers.includes(b),
  ).length;
  const fixedMainTextByPcmSha = new Map(
    [...fixed.clips.entries()]
      .filter(([branch]) =>
        branchPlaybackStates[branch].includes(
          WORKER_PLAYBACK_STATES.MAIN_DIALOGUE,
        ),
      )
      .map(([branch, { bytes }]) => [
        createHash("sha256")
          .update(ulawToPcm16Le(Buffer.concat(packetizeUlaw20ms(bytes))))
          .digest("hex"),
        phrases[branch],
      ]),
  );
  const unclear = async (branch, times, change = {}) => {
    const caller = clearCaller();
    const summary = {};
    const { cut } = caller;
    let activeText = null;
    let left = times;
    const result = await checkClips(summary, everything, {
      ...caller,
      async say(said) {
        activeText = said.text;
        caller.asked.push([said.text, said.speaker, said.edges, said.speed]);
        return Buffer.alloc(321, 9 + caller.asked.length).toString("base64");
      },
      async cut(frames, text) {
        activeText = text;
        return cut(frames, text);
      },
      async hear(request) {
        const pcmSha = createHash("sha256")
          .update(Buffer.from(request.pcm, "base64"))
          .digest("hex");
        const text =
          request.rate === 8000 && fixedMainTextByPcmSha.has(pcmSha)
            ? fixedMainTextByPcmSha.get(pcmSha)
            : activeText;
        const wrong = text === phrases[branch] && left-- > 0;
        return wrong ? both("private@example.invalid") : both(text);
      },
      ...change,
    }).catch(({ message }) => message);
    const { A } = JSON.parse(formatSafeStructuredLog(summary)).caller.voices;
    return {
      result,
      summary,
      takes: A.takes,
      passed: A.checks,
      diagnostics: A.diagnostics,
      caller,
    };
  };
  // Fixed decisive clip ("reject"): re-cut 3x on identical fixed bytes, 0 extra say() calls.
  {
    const { result, takes, caller, diagnostics } = await unclear("reject", 2);
    assert.equal(takes.reject, 3);
    assert.equal(caller.asked.length, liveCount);
    assert.equal(
      caller.asked.some(([text]) => text === phrases.reject),
      false,
    );
    const expectedWire = Buffer.concat(
      packetizeUlaw20ms(fixed.clips.get("reject").bytes),
    );
    assert.deepEqual(Buffer.concat(result.A.get("reject").frames), expectedWire);
    assert.equal(diagnostics.reject.length, 3);
    assert.ok(diagnostics.reject[0].vosk_ed > 0);
    assert.ok(diagnostics.reject[1].vosk_ed > 0);
    assert.equal(diagnostics.reject[2].vosk_ed, 0);
    assert.equal(diagnostics.reject[2].sense_ed, 0);
  }
  // Live non-decisive clip ("pickup"): re-synthesized 3x, 3rd take selected.
  {
    const { result, takes, caller } = await unclear("pickup", 2);
    assert.equal(takes.pickup, 3);
    assert.equal(caller.asked.length, liveCount + 2);
    const said = caller.asked.findLastIndex(
      ([text]) => text === phrases.pickup,
    );
    const [frame] = result.A.get("pickup").frames;
    assert.equal(frame[0], 10 + said);
  }
  const { result, summary, takes, passed, diagnostics } = await unclear(
    "reject",
    3,
  );
  assert.equal(result, "caller_check");
  assert.equal(takes.reject, 3);
  assert.equal(diagnostics.reject.length, 3);
  // The others are still checked, so the receipt shows all that is unclear.
  assert.deepEqual(
    passed,
    Object.fromEntries(
      Object.keys(phrases).map((name) => [name, name !== "reject"]),
    ),
  );
  assert.doesNotMatch(JSON.stringify(summary), /private|\p{Script=Han}/u);
  // An answer that the worker does not take is not clear either.
  const untaken = await unclear("reject", 0, { cut: async () => null });
  assert.equal(untaken.result, "caller_check");
  assert.equal(untaken.takes.confirm, 3);
  assert.deepEqual(untaken.diagnostics.confirm, [
    { take: 1, cut_bytes: 0, vosk_ed: null, sense_ed: null },
    { take: 2, cut_bytes: 0, vosk_ed: null, sense_ed: null },
    { take: 3, cut_bytes: 0, vosk_ed: null, sense_ed: null },
  ]);
});

test("caller synthesis or recognition errors stop before any corpus is returned", async () => {
  for (const [change, error] of [
    [
      {
        async say() {
          throw Error("not_available");
        },
      },
      /not_available/,
    ],
    [
      { say: async () => Buffer.alloc(320, 255).toString("base64") },
      /synthesis/,
    ],
    [{ say: async () => "" }, /synthesis/],
    [
      {
        async hear() {
          throw Error("recognition");
        },
      },
      /recognition/,
    ],
  ]) {
    const summary = {};
    const caller = clearCaller();
    await assert.rejects(
      checkClips(summary, everything, { ...caller, ...change }),
      error,
    );
    assert(caller.asked.length <= 1);
    const { checks } = summary.caller.voices.A;
    assert(Object.values(checks).every((passed) => !passed));
  }
});

test("caller corpus does not synthesize confirm alternates and B02 reask sends verified fixed confirm bytes", async () => {
  assert.equal("synthesizeConfirmAlternates" in callerModule, false);
  const fixedDir = DEFAULT_FIXED_CLIPS_DIR;
  const manifest = JSON.parse(
    readFileSync(join(fixedDir, "manifest.json"), "utf8"),
  );
  const confirmRaw = readFileSync(join(fixedDir, manifest.clips.confirm.file));
  const confirmFrames = packetizeUlaw20ms(confirmRaw);
  const expectedConfirmWire = Buffer.concat(confirmFrames);
  const expectedConfirmSha = createHash("sha256")
    .update(expectedConfirmWire)
    .digest("hex");

  // checkClips produces only "confirm" for A (no confirm_reask_1/confirm_reask_2)
  // and never invokes live synthesis for fixed decisive clips.
  const checkSummary = {};
  const checked = await checkClips(
    checkSummary,
    { A: ["confirm"] },
    {
      say: async () => {
        throw Error("must_not_synthesize_fixed_confirm");
      },
      cut: async (frames) => Buffer.concat(frames),
      hear: async () => [phrases.confirm, phrases.confirm],
      fixedClipsDir: fixedDir,
    },
  );
  assert.deepEqual([...checked.A.keys()], ["confirm"]);
  assert.equal(checked.A.get("confirm").wireSha256, expectedConfirmSha);

  // Even if an unexpected confirm_reask_1 key is injected into clips,
  // B02 reask MUST ignore it and send the verified "confirm" clip bytes.
  const runB02Reask = async (tamperReaskWire = false) => {
    const loud = Buffer.alloc(160, 0x10);
    const quiet = Buffer.alloc(160, 0xff);
    const frames = [];
    const txChunks = [];
    const txSent = {
      get count() {
        return txChunks.length;
      },
      since: (idx) => Buffer.concat(txChunks.slice(idx)),
    };
    const rx = {
      get count() {
        return frames.length;
      },
      since: (idx) => Buffer.concat(frames.slice(idx)),
    };
    const playback = { drained: true };
    const queue = [];
    const push = queue.push.bind(queue);
    const clips = new Map([
      ["b02_request", [quiet, loud]],
      ["confirm", confirmFrames],
      ["confirm_reask_1", [Buffer.alloc(160, 0x55)]],
    ]);
    const clipDigests = new Map([
      [
        "b02_request",
        createHash("sha256")
          .update(Buffer.concat([quiet, loud]))
          .digest("hex"),
      ],
      ["confirm", expectedConfirmSha],
    ]);
    const live = {
      ready: true,
      completed: 0,
      channel: "channel",
      connection: "connection",
      mediaSession: "session",
      readback: Buffer.concat([loud, loud]),
    };
    const report = { scenario: "B02", api: [], turns: [], diagnostics: {} };
    let markers = 0;
    let ids = 0;
    const base = {
      ...pending.session,
      voice_session_id: "session",
      confirmation_state: "absent",
      active_confirmation_id: null,
      session_version: 1,
      handoff_queued: false,
      proposal_ref: "proposal",
      proposal_current: true,
      order_id: null,
      timing: "scheduled",
      time_zone: "Asia/Taipei",
      route_matches: true,
      effect: "create_booking",
    };
    const slots = new Map();
    const follow = followPrompts(live);
    let sentCount = 0;
    let confirmAnswers = 0;
    const summary = (id, sequence) => {
      frames.push(loud, loud);
      markers++;
      base.active_confirmation_id = id;
      base.confirmation_state = "awaiting_answer";
      slots.set(id, {
        confirmation_id: id,
        state: "awaiting_answer",
        armed_after_playback_seq: String(sequence),
        playback_generation: 1,
        readback_playback_id: "playback-" + id,
      });
      live.armed = {
        session: "session",
        confirmation: id,
        sequence,
        generation: 1,
      };
    };
    queue.push = (...packets) => {
      push(...packets);
      setImmediate(() => {
        const chunk = Buffer.concat(packets);
        if (tamperReaskWire && sentCount === 2) {
          const bad = Buffer.from(chunk);
          bad[0] ^= 0xff;
          txChunks.push(bad);
        } else {
          txChunks.push(chunk);
        }
        queue.length = 0;
        sentCount += 1;
        if (sentCount === 1) {
          summary("first", 1);
        } else {
          confirmAnswers += 1;
          if (confirmAnswers === 1) {
            follow({ prompt: { id: ++ids, kind: "reask", ms: ids } });
            follow({ question: ids });
            frames.push(loud);
            follow({ question: ids, complete: true });
          } else {
            const slot = slots.get(base.active_confirmation_id);
            live.decision = {
              role: "confirmation",
              callHash: "hash",
              sourceUtteranceRefs: ["utterance"],
            };
            report.api.push({
              tool_name: "respond_to_confirmation",
              session_sha256: db.publicState(base).session_sha256,
              call_id_sha256: "hash",
              outcome: "ok",
            });
            slot.decision = "confirm";
            slot.state = "consumed";
            base.confirmation_state = "consumed";
            base.active_confirmation_id = null;
            base.receipt_status = "succeeded";
            base.work_status = "pending";
            base.order_id = "order";
          }
        }
      });
    };
    await converse({
      run: {},
      fixture: {},
      clips,
      clipDigests,
      txSent,
      bridge: {
        ariServer: {
          core: {
            getMediaAudioSummary: () => ({ buffering_markers_count: markers }),
          },
        },
      },
      live,
      report,
      rx,
      playback,
      queue,
      signal: AbortSignal.timeout(5000),
      store: {
        publicState: db.publicState,
        readSlot: async (_run, _fixture, _channel, presented) => ({
          ...base,
          confirmation_id: null,
          ...slots.get(presented ?? base.active_confirmation_id),
        }),
        capturePresentation: async (_run, s, armed) => ({
          playbackId: s.readback_playback_id,
          playbackGeneration: armed.generation,
          playbackSequence: armed.sequence,
          armedAtInputEpoch: 0,
          proposal: {
            proposalRef: s.proposal_ref,
            authoritativeReadback:
              "預約1月1日上午6點30分，上車 中山路100號，下車 中央路20號，乘客 1 位。請問正確嗎？",
            expiresAt: new Date(Date.now() + 180_000).toISOString(),
            payload: {
              timing: {
                mode: "scheduled",
                pickup_at: "2027-01-01T06:30:00+08:00",
                time_zone: "Asia/Taipei",
              },
              passengerCount: 1,
            },
          },
        }),
      },
    });
    return { report, txChunks };
  };

  const ok = await runB02Reask(false);
  const confirmTurns = ok.report.turns.filter((t) => t.branch === "confirm");
  assert.equal(confirmTurns.length, 2);
  assert.equal(confirmTurns[0].clip_sha256, expectedConfirmSha);
  assert.equal(confirmTurns[1].clip_sha256, expectedConfirmSha);
  assert.equal(
    createHash("sha256").update(ok.txChunks[1]).digest("hex"),
    expectedConfirmSha,
  );
  assert.equal(
    createHash("sha256").update(ok.txChunks[2]).digest("hex"),
    expectedConfirmSha,
  );

  await assert.rejects(() => runB02Reask(true), /clip_bytes_mismatch/);
});

test("stalls distinguish missing responses, ASR, unmapped questions, and handoff", () => {
  const args = {
    ...pending,
    session: { ...pending.session, confirmation_state: "absent" },
  };
  // Silence still falls straight to no_branch/asr_empty; it never spends a
  // pardon retry on a question the caller could not even hear.
  assert.equal(nextTurn({ ...args, question: " " }), null);
  // An unmapped but audible question gets up to pardonLimit retries asking
  // the AI to repeat itself before the call gives up as no_branch.
  assert.equal(nextTurn({ ...args, question: "天氣如何" }), "pardon");
  assert.equal(
    nextTurn({
      ...args,
      question: "天氣如何",
      history: [...args.history, ...Array(pardonLimit - 1).fill("pardon")],
    }),
    "pardon",
  );
  assert.equal(
    nextTurn({
      ...args,
      question: "天氣如何",
      history: [...args.history, ...Array(pardonLimit).fill("pardon")],
    }),
    null,
  );
  assert.equal(
    nextTurn({ ...args, question: "從哪出發要去哪裡", history: ["request"] }),
    "route",
  );
  assert.equal(nextTurn({ ...args, question: "请问从哪里出发" }), "pickup");
  const timeout = {
    error: new DOMException("", "TimeoutError"),
    completed: 0,
    packets: 0,
  };
  assert.equal(stallCode(timeout), "model_no_response");
  assert.equal(stallCode({ ...timeout, completed: 1 }), "model_no_audio");
  assert.equal(stallCode({ ...timeout, packets: 1 }), "model_incomplete");
  assert.equal(
    stallCode({ ...timeout, session: { dialog: "handoff_wait" } }),
    "handoff_wait",
  );
  for (const [reason, code] of [
    ["recognition", "recognizer_error"],
    ["asr_empty", "asr_empty"],
    ["no_branch", "no_branch"],
    ["needs_input_loop", "branch_limit"],
    ["private@example.invalid", "turn_error"],
  ])
    assert.equal(
      stallCode({ error: Error(reason), completed: 1, packets: 1 }),
      code,
    );
});

// Real Vertex framing, Gemini session, scheduling, tool executor and HTTP
// serialization. Only the socket, admission inputs and HTTP peer are local.
// Stop at the observed request with a transport failure, never resolve Geo.
const vertex = {
  provider: "gemini_vertex",
  project: profile.project,
  location: profile.region,
  apiVersion: profile.protocol,
  modelId: profile.model,
};
const endpoint = hosting.hostedNativeVoiceEndpoint(vertex);
const privateMarker = "PRIVATE_WIRE_MARKER";
const missing = { mode: "search", field: "pickup" };
const complete = { ...missing, description: privateMarker };
const locationCall = (id, args) => ({ id, name: "resolve_location", args });

function localVertex(t, wrap = (Socket) => Socket, overrides = {}) {
  const sockets = [];
  class MemorySocket extends EventTarget {
    readyState = 1;
    bufferedAmount = 0;
    sent = [];
    constructor() {
      super();
      sockets.push(this);
    }
    send(data) {
      if (this.failSend) throw Error("offline send failure");
      this.sent.push(data);
    }
    frame(value) {
      const data = JSON.stringify(value);
      this.dispatchEvent(new MessageEvent("message", { data }));
    }
    calls(...functionCalls) {
      this.frame({ toolCall: { functionCalls } });
    }
    open() {
      this.dispatchEvent(new Event("open"));
      this.frame({ setupComplete: {} });
    }
    close() {
      this.readyState = 3;
      this.dispatchEvent(new Event("close"));
    }
    replies() {
      return this.sent.flatMap(
        (data) => JSON.parse(data).toolResponse?.functionResponses ?? [],
      );
    }
  }
  const factory = hosting.createHostedNativeVoiceTransportFactory(
    vertex,
    {
      expiresAt: Date.now() + 30000,
      signal: t.signal,
      allowsTarget: (target) => target.modelId === profile.model,
    },
    wrap(MemorySocket),
  );
  const newSession = () =>
    new gemini.GeminiLiveDuplexSession(factory, {
      url: endpoint,
      model: `projects/${profile.project}/locations/${profile.region}/publishers/google/models/${profile.model}`,
      headers: { Authorization: "Bearer synthetic" },
      voice: "Aoede",
    });
  overrides.beforeDialogue?.({ sockets, newSession });
  const session = newSession();
  const report = {
    ...apiArgs.report,
    api: [],
    failures: [],
    diagnostics: { codes: [] },
  };
  const core = createApiObserverCore(
    ingressOptions(
      {},
      report,
      async () =>
        new Response("{}", {
          status: 503,
          headers: { "x-drts-candidate-sha": report.candidate_sha },
        }),
    ),
  );
  const client = new apiClient.VoiceApiClient({
    baseUrl: "http://127.0.0.1",
    async fetchImpl(url, { method, body }) {
      const result = await core.handleRequest({
        url: url.pathname,
        method,
        body,
      });
      return new Response(result.body, { status: result.statusCode });
    },
  });
  const execute = wiring.createNativeToolCallExecutor({
    getSession: async () => ({
      session: {
        voiceSessionId: "unit",
        resourceScopeId: "scope",
        sessionVersion: 1,
        routeProfileVersion: 1,
        leaseEpoch: 1,
      },
    }),
    issueCapability: async () => ({ token: "unit" }),
    executeToolCall: client.executeToolCall.bind(client),
  });
  const route = new routes.NativeVoiceCallRoute({
    sessionId: "unit",
    scopeId: "scope",
    principalId: "worker",
    outputSampleRateHz: 8000,
    pbx: { sendAudio() {}, flush() {} },
    createDuplexSession: () => session,
    executeToolCall: (...args) => execute("unit", ...args),
    ...overrides,
  });
  t.after(() => route.close());
  const normal = sockets.at(-1);
  normal.open();
  assert.ok(route.isConnected());
  return {
    normal,
    report,
    route,
    session,
    async confirmation() {
      session.requestConfirmationDecision(
        {
          requestId: "unit",
          instructions: privateMarker,
          audio: Uint8Array.of(255),
        },
        t.signal,
      );
      const child = sockets[sockets.indexOf(normal) + 1];
      child.open();
      await drain();
      return child;
    },
  };
}

const wireCases = [
  // Incoming call, schema result, sent response class, observed HTTP requests.
  [
    "missing description",
    locationCall("first", missing),
    false,
    "INVALID_TOOL_ARGUMENTS",
    0,
  ],
  ["same ID corrected", locationCall("first", complete), true, null, 0],
  [
    "new ID corrected",
    locationCall("f".repeat(153), complete),
    true,
    "CAPABILITY_UNAVAILABLE",
    1,
  ],
  ["duplicate invalid", locationCall("f".repeat(153), missing), false, null, 0],
  [
    "args omitted",
    { id: "omitted", name: "list_bookings" },
    true,
    "CAPABILITY_UNAVAILABLE",
    1,
  ],
  [
    "args null",
    { id: "explicit", name: "list_bookings", args: null },
    true,
    "CAPABILITY_UNAVAILABLE",
    1,
  ],
  [
    "unknown key",
    locationCall(privateMarker, {
      ...complete,
      [privateMarker]: privateMarker,
    }),
    false,
    "INVALID_TOOL_ARGUMENTS",
    0,
  ],
  [
    "location omitted",
    locationCall("no-args", undefined),
    false,
    "INVALID_TOOL_ARGUMENTS",
    0,
  ],
  [
    "location null",
    locationCall("null", null),
    false,
    "INVALID_TOOL_ARGUMENTS",
    0,
  ],
  ["blank ID", locationCall(" ", missing), false, null, 0],
  [
    // VOICE-TOOL-SCHEMA-PARITY-20261215 (#4039) folded the generation-prefixed
    // length cap into the same validId check as invalid-argument feedback, so
    // an oversized id now gets no correction reply at all (like "long valid
    // args" below), not an INVALID_TOOL_ARGUMENTS reply.
    "long ID",
    locationCall("x".repeat(154), missing),
    false,
    null,
    0,
  ],
  ["long valid args", locationCall("y".repeat(154), complete), true, null, 0],
  [
    "null field",
    locationCall("null-field", { ...missing, description: null }),
    false,
    "INVALID_TOOL_ARGUMENTS",
    0,
  ],
];

function diagnostics(contract = contracts, readback) {
  const messages = [];
  return {
    messages,
    wrap: (Socket) =>
      observeVertex(Socket, {
        endpoint,
        contracts: contract,
        readback,
        publish: (msg) => messages.push(JSON.parse(JSON.stringify(msg))),
        stop: () => messages.push({ stop: true }),
      }),
    rows(api = []) {
      assert.ok(!messages.some((msg) => msg.stop || msg.traceError));
      const rows = providerDiagnostics(
        messages.filter((msg) => msg.trace),
        api,
      );
      assert.ok(!JSON.stringify(messages).includes(privateMarker));
      assert.ok(!JSON.stringify(rows).includes(privateMarker));
      assert.ok(!/[a-f0-9]{64}/.test(JSON.stringify(rows)));
      assert.ok(formatSafeStructuredLog(rows) === JSON.stringify(rows));
      return rows;
    },
  };
}

test("Gemini schema, actual sends and API ingress are separate observations", async (t) => {
  const trace = diagnostics();
  const plain = localVertex(t);
  const { normal, report } = localVertex(t, trace.wrap);
  for (const [label, call, accepted, code, requests] of wireCases) {
    const before = report.api.length;
    const sent = normal.replies().length;
    plain.normal.calls(call);
    normal.calls(call);
    await drain();
    const replies = normal.replies().slice(sent);
    assert.equal(replies.length, Number(code !== null), label);
    assert.equal(replies[0]?.response.error_code ?? null, code, label);
    assert.equal(report.api.length - before, requests, label);
    const row = trace.rows(report.api).at(-1);
    assert.equal(row.accepted, accepted, label);
    assert.equal(
      row.response,
      !code
        ? "none"
        : code === "INVALID_TOOL_ARGUMENTS"
          ? "invalid_arguments"
          : "other",
      label,
    );
    assert.equal(row.api, requests ? "observed" : "not_observed", label);
  }
  normal.close();
  await drain();
  const rows = trace.rows(report.api);
  assert.equal(rows.length, wireCases.length);
  assert.ok(JSON.stringify(normal.sent) === JSON.stringify(plain.normal.sent));
  assert.deepEqual(report.api, plain.report.api);
  for (const [index, row] of rows.entries()) {
    assert.equal(row.sequence, index + 2);
    assert.equal(row.role, "dialogue");
    assert.equal(row.repeated, [1, 3].includes(index));
    const next = rows[index + 1];
    assert.equal(
      row.next,
      !next ? "stopped" : row.tool === next.tool ? "retry" : "other_tool",
    );
    t.diagnostic(
      `${wireCases[index][0]} accepted=${row.accepted} reply=${row.response} next=${row.next} api=${row.api}`,
    );
  }
  assert.equal(rows[0].mode, "search");
  assert.deepEqual(rows[0].issues, [
    { code: "invalid_type", path: ["args", "description"] },
  ]);
  assert.equal(rows[2].id_shape, "valid");
  assert.equal(rows[4].args_shape, "omitted");
  assert.equal(rows[5].args_shape, "null");
  assert.deepEqual(rows[6].issues, [
    { code: "unrecognized_keys", path: ["unknown_key"] },
  ]);
  assert.equal(rows[9].id_shape, "invalid");
  assert.equal(rows[10].id_shape, "too_long");
  assert.deepEqual(
    rows.at(-1).fields.find((f) => f.key === "description"),
    { key: "description", empty: true },
  );
});

test("isolated setup is counted even without a decision and only contract decision codes leave the observer", async (t) => {
  for (const decision of [
    "confirm",
    "reject",
    "unclear",
    "correct",
    privateMarker,
  ]) {
    const trace = diagnostics();
    const { confirmation } = localVertex(t, trace.wrap);
    await drain();
    assert.deepEqual(connectionCounts(trace.messages), {
      dialogue: 1,
      confirmation: 0,
    });
    const child = await confirmation();
    assert.deepEqual(connectionCounts(trace.messages), {
      dialogue: 1,
      confirmation: 1,
    });
    assert.deepEqual(trace.rows(), []);
    child.calls({
      id: "isolated",
      name: "respond_to_confirmation",
      args: { proposal_ref: privateMarker, decision },
    });
    await drain();
    const [row] = trace.rows();
    assert.equal(row.role, "confirmation");
    assert.equal(
      row.decision,
      decision === privateMarker ? "invalid" : decision,
    );
    assert.deepEqual(connectionCounts(trace.messages), {
      dialogue: 1,
      confirmation: 1,
    });
  }
});

test("Gemini confirmation and dialogue never share IDs, responses, or next turns", async (t) => {
  const trace = diagnostics();
  const { normal, report, confirmation } = localVertex(t, trace.wrap);
  const child = await confirmation();
  normal.calls(locationCall(privateMarker, missing));
  child.calls({ id: privateMarker, name: "respond_to_confirmation", args: {} });
  normal.calls(locationCall("corrected", complete));
  await drain();
  assert.equal(child.replies().length, 0);
  assert.equal(normal.replies().length, 2);
  const rows = trace.rows(report.api);
  assert.equal(rows.length, 3);
  const [first, last] = rows.filter((r) => r.socket === 1);
  const isolated = rows.find((r) => r.socket === 2);
  assert.equal(first.sequence, isolated.sequence);
  assert.equal(first.response, "invalid_arguments");
  assert.equal(first.next, "retry");
  assert.equal(last.api, "observed");
  assert.equal(isolated.role, "confirmation");
  assert.equal(isolated.repeated, false);
  assert.equal(isolated.accepted, false);
  assert.equal(isolated.response, "none");
  assert.equal(isolated.next, "stopped");
  assert.equal(isolated.api, "unknown");
  assert.equal(report.api.length, 1);
});

test("Gemini answers an unknown tool call once, and a later send failure never implies further corrective feedback", async (t) => {
  const trace = diagnostics();
  const { normal, report } = localVertex(t, trace.wrap);
  // VOICE-UNKNOWN-TOOL-REPLY-20261216 (#4063) answers every rejected call
  // (undeclared name or malformed args) instead of staying silent, so this
  // first, still-sendable call gets its one UNKNOWN_TOOL correction.
  normal.calls({
    id: privateMarker,
    name: privateMarker,
    args: { mode: privateMarker },
  });
  normal.failSend = true;
  normal.calls(
    locationCall("bad", { mode: privateMarker, description: privateMarker }),
  );
  await drain();
  const rows = trace.rows(report.api);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].tool, "unknown");
  assert.ok(
    rows.every(
      (row) =>
        row.mode === "unknown" && !row.accepted && row.response === "none",
    ),
  );
  assert.equal(normal.replies().length, 1);
  assert.equal(report.api.length, 0);
});

test("Blob decoding orders observation only and never stalls another Vertex socket", async () => {
  const trace = diagnostics();
  class Peer extends EventTarget {
    sent = [];
    send(data) {
      this.sent.push(data);
    }
  }
  const Socket = trace.wrap(Peer);
  const a = new Socket(endpoint),
    b = new Socket(endpoint);
  const gate = Promise.withResolvers();
  class Late extends Blob {
    async text() {
      await gate.promise;
      return super.text();
    }
  }
  const first = new Late([
    JSON.stringify({
      setupComplete: {},
      toolCall: { functionCalls: [locationCall(privateMarker, missing)] },
    }),
  ]);
  const second = JSON.stringify({
    serverContent: {
      turnComplete: true,
      modelTurn: {
        parts: [
          { text: privateMarker },
          { inlineData: { data: privateMarker } },
        ],
      },
    },
  });
  const raw = [];
  a.addEventListener("message", ({ data }) => raw.push(data));
  const emit = (peer, data) =>
    peer.dispatchEvent(new MessageEvent("message", { data }));
  emit(a, first);
  const reply = JSON.stringify({
    toolResponse: {
      functionResponses: [
        {
          id: privateMarker,
          name: "resolve_location",
          response: {
            outcome: "invalid_input",
            error_code: "INVALID_TOOL_ARGUMENTS",
            retryable: true,
            error_message: privateMarker,
          },
        },
      ],
    },
  });
  a.send(reply);
  emit(a, second);
  emit(
    b,
    new TextEncoder().encode(
      JSON.stringify({
        setupComplete: {},
        usageMetadata: { promptTokenCount: 100, totalTokenCount: 120 },
      }),
    ).buffer,
  );
  assert.ok(raw[0] === first && raw[1] === second && a.sent[0] === reply);
  await drain();
  assert.ok(trace.messages.some((m) => m.socket === 2 && m.ready));
  assert.ok(
    trace.messages.some((m) => m.socket === 2 && m.usage?.micros === 540),
  );
  assert.ok(
    !trace.messages.some(
      (m) =>
        m.socket === 1 &&
        (m.ready || m.complete || (m.trace && m.trace.openedMs === undefined)),
    ),
  );
  gate.resolve();
  await drain();
  assert.deepEqual(
    trace.messages
      .filter((m) => m.socket === 1 && (m.ready || m.complete))
      .map((m) => !!m.ready),
    [true, false],
  );
  const [row] = trace.rows();
  assert.equal(row.sequence, 1);
  assert.equal(row.response, "invalid_arguments");
  assert.equal(row.next, "model_turn");
});

test("Gemini malformed envelopes answer once per ID, so a reused ID never takes a later reply or API observation", async (t) => {
  const trace = diagnostics();
  const { normal, report } = localVertex(t, trace.wrap);
  // Array args are not a declared tool's object shape, but #4063 still
  // answers both (INVALID_TOOL_ARGUMENTS) and consumes their IDs immediately.
  normal.calls(locationCall("reusable", []), locationCall("another", []));
  assert.equal(normal.replies().length, 2);
  // Reusing either ID is dropped outright, even with otherwise-valid args,
  // because the ID was already consumed above.
  normal.calls(
    locationCall("reusable", complete),
    locationCall("another", missing),
  );
  assert.equal(normal.replies().length, 2);
  normal.calls(locationCall("reusable", missing));
  await drain();
  assert.equal(report.api.length, 0);
  assert.equal(normal.replies().length, 2);
  const rows = trace.rows(report.api);
  assert.deepEqual(
    rows.map((r) => [r.sequence, r.response, r.api]),
    [
      [2, "invalid_arguments", "not_observed"],
      [2, "invalid_arguments", "not_observed"],
      [3, "none", "not_observed"],
      [3, "none", "not_observed"],
      [4, "none", "not_observed"],
    ],
  );
});

test("Vertex projection failure preserves delivery and metering, unreadable usage stops", async (t) => {
  const trace = diagnostics({
    ...contracts,
    get voiceAgentToolCallSchema() {
      throw Error(privateMarker);
    },
  });
  const { normal, report } = localVertex(t, trace.wrap);
  normal.calls(locationCall(privateMarker, complete));
  normal.frame({
    usageMetadata: { promptTokenCount: 100, totalTokenCount: 120 },
  });
  await drain();
  assert.equal(report.api.length, 1);
  assert.equal(normal.replies().length, 1);
  assert.equal(trace.messages.filter((msg) => msg.traceError).length, 1);
  assert.ok(trace.messages.some((msg) => msg.usage?.micros === 540));
  assert.ok(!trace.messages.some((msg) => msg.stop));
  assert.ok(!JSON.stringify(trace.messages).includes(privateMarker));
  normal.frame({ usageMetadata: {} });
  await drain();
  assert.equal(trace.messages.at(-1).stop, true);
});

test("the synthetic SIP From is a dialable, obviously-fake caller, never written to the receipt", () => {
  // Mirrors VoicePbxAdmissionService#callerPhoneOrUnknown's acceptance shape
  // (apps/api/src/modules/voice-booking/voice-pbx-admission.service.ts):
  // only this shape makes it through as assertedCallerPhone instead of
  // "unknown", which is what this harness needs for a caller_present=true
  // positive-case receipt (VOICE-CALLER-NUMBER-ADMISSION-20261215).
  assert.match(SYNTHETIC_CALLER_NUMBER, /^\+?\d{8,15}$/);
  assert.doesNotMatch(SYNTHETIC_CALLER_NUMBER, /^(?:\+0|0+$)/);
  // NANP reserves central office code 555, subscriber 0100-0199, for
  // fiction -- never assigned to any real subscriber.
  assert.match(SYNTHETIC_CALLER_NUMBER, /^\+155555501\d{2}$/);
  for (const path of ["./run.mjs", "./database.ts", "./policy.mjs"]) {
    const source = readFileSync(new URL(path, import.meta.url), "utf8");
    assert.ok(!source.includes(SYNTHETIC_CALLER_NUMBER), path);
  }
});

test("a synchronize push that only touches the README skips the isolated call, anything else still runs it", () => {
  const before = "a".repeat(40);
  const synchronize = { action: "synchronize", before };
  assert.equal(
    needsIsolatedCall(synchronize, {
      status: "ahead",
      files: [README_PATH],
    }),
    false,
  );
  for (const compare of [
    { status: "ahead", files: [README_PATH, "other.mjs"] },
    { status: "ahead", files: ["other.mjs"] },
    { status: "ahead", files: [] },
    { status: "ahead", files: null },
    { status: "behind", files: [README_PATH] },
    { status: "diverging", files: [README_PATH] },
    { status: "identical", files: [README_PATH] },
    null,
  ])
    assert.equal(needsIsolatedCall(synchronize, compare), true);
});

test("the before/after diff only governs a synchronize push; opened, reopened and an unusable before all fail open", () => {
  const compare = { status: "ahead", files: [README_PATH] };
  for (const action of ["opened", "reopened", undefined, ""])
    assert.equal(
      needsIsolatedCall({ action, before: "a".repeat(40) }, compare),
      true,
    );
  for (const before of [
    "0".repeat(40),
    "",
    undefined,
    "not-a-sha",
    "a".repeat(39),
    "A".repeat(40),
  ])
    assert.equal(
      needsIsolatedCall({ action: "synchronize", before }, compare),
      true,
    );
});

test("checkChangeScope only calls the GitHub comparison for a synchronize push with a usable before, and fails open otherwise", () => {
  let calls = 0;
  const compareFn = (repository, before, head) => {
    calls += 1;
    assert.equal(repository, "ajoe734/drts-fleet-platform");
    assert.equal(before, "a".repeat(40));
    assert.equal(head, "b".repeat(40));
    return { status: "ahead", files: [README_PATH] };
  };
  const env = {
    GITHUB_REPOSITORY: "ajoe734/drts-fleet-platform",
    GITHUB_EVENT_ACTION: "synchronize",
    GITHUB_EVENT_BEFORE: "a".repeat(40),
    CANDIDATE_SHA: "b".repeat(40),
  };
  assert.equal(checkChangeScope(env, compareFn), false);
  assert.equal(calls, 1);
  for (const bad of [
    { ...env, GITHUB_EVENT_ACTION: "opened" },
    { ...env, GITHUB_EVENT_BEFORE: "0".repeat(40) },
    { ...env, GITHUB_EVENT_BEFORE: "not-a-sha" },
  ])
    assert.equal(
      checkChangeScope(bad, () => {
        throw Error("must not compare");
      }),
      true,
    );
  assert.equal(
    checkChangeScope({ ...env }, () => null),
    true,
  );
});

test("readback measures the actual route and main socket only after completion", async (t) => {
  const readback = observeReadback({
    route: routes.NativeVoiceCallRoute.prototype,
    gemini: gemini.GeminiLiveDuplexSession.prototype,
    echo: echo.ConfirmationEchoReference.prototype,
  });
  t.after(readback.restore);
  const { stats } = readback;
  let changes = 0;
  readback.onChange = () => changes++;
  const { normal, route, session, confirmation } = localVertex(t, (Socket) =>
    observeVertex(Socket, {
      endpoint,
      contracts,
      readback,
      publish() {},
      stop() {
        assert.fail("unexpected stop");
      },
    }),
  );
  const packet = Buffer.alloc(160, 255);
  const audioEvent = {
    serverContent: {
      modelTurn: {
        parts: [
          {
            inlineData: { mimeType: "audio/pcm;rate=24000", data: "AAAAAA==" },
          },
        ],
      },
      turnComplete: true,
    },
  };
  route.handleInboundAudio(packet);
  normal.frame(audioEvent);
  session.appendApplicationEvent({
    event_type: "confirmation_readback_interrupted",
  });
  assert.equal(readback.active(), false);
  assert.equal(changes, 1);
  assert.equal(stats.interrupted, 1);
  assert.equal(stats.interrupted_ms.length, 1);
  session.appendApplicationEvent({
    event_type: "confirmation_readback_completed",
    public_projection: { privateMarker },
  });
  assert.equal(stats.begin_available, 0);
  assert.equal(session.beginConfirmationInput, undefined);
  route.handleInboundAudio(packet);
  const child = await confirmation();
  child.frame(audioEvent);
  normal.frame(audioEvent);
  normal.frame({ serverContent: { interrupted: true } });
  normal.frame({ toolCall: { functionCalls: [] } });
  normal.failSend = true;
  assert.throws(() =>
    normal.send(
      JSON.stringify({ realtimeInput: { audio: { data: privateMarker } } }),
    ),
  );
  normal.failSend = false;
  normal.frame({ goAway: {} });
  normal.dispatchEvent(
    Object.assign(new Event("close"), { code: 1001, reason: privateMarker }),
  );
  await drain();
  assert.equal(stats.completed, 1);
  assert.equal(stats.inbound, 1);
  assert.equal(stats.request_calls, 1);
  assert.equal(stats.request_errors, 0);
  // Completion, first send, request, first output, interrupt, tool, goAway, close.
  assert(changes >= 8);
  assert.deepEqual(stats.dialogue, {
    sent_audio: 1,
    interrupted: 1,
    turn_complete: 1,
    tool_call: 1,
    go_away: 1,
    audio: 1,
    close_code: 1001,
  });
  assert(validReadbackStats(stats));
  assert(!formatSafeStructuredLog(stats).includes(privateMarker));
});

test("readback preserves results, receiver and thrown objects, including optional begin", async () => {
  const failure = Object.assign(new TypeError(privateMarker), {
    name: privateMarker,
  });
  const gemini = {
    appendApplicationEvent() {
      return this;
    },
    beginConfirmationInput() {
      throw failure;
    },
    requestConfirmationDecision() {
      throw failure;
    },
  };
  const echo = {
    checkAnswerPacket(result) {
      return result;
    },
    canIsolateAnswer() {
      return true;
    },
    dispose() {
      return this;
    },
  };
  const route = {
    handleInboundAudio(result, voiced) {
      if (result === failure) throw failure;
      return echo.checkAnswerPacket(result, voiced);
    },
  };
  const original = route.handleInboundAudio;
  const { stats, restore } = observeReadback({ route, echo, gemini });
  assert.equal(route.handleInboundAudio(true, true), true);
  echo.dispose();
  assert.equal(
    gemini.appendApplicationEvent({
      event_type: "confirmation_readback_completed",
    }),
    gemini,
  );
  for (const [result, voiced] of [
    [undefined, false],
    [false, true],
    [undefined, true],
    [true, true],
  ])
    assert.equal(route.handleInboundAudio(result, voiced), result);
  assert.equal(echo.canIsolateAnswer(), true);
  assert.equal(echo.dispose(), echo);
  for (const fn of [
    () => route.handleInboundAudio(failure),
    () => gemini.beginConfirmationInput(),
    () => gemini.requestConfirmationDecision(),
  ])
    assert.throws(fn, (error) => error === failure);
  restore();
  assert.equal(route.handleInboundAudio, original);
  assert.deepEqual(stats.checks, { true: 1, false: 1, undefined: 2 });
  assert.equal(stats.first_non_false_voiced, 2);
  assert.equal(stats.first_non_false_inbound, 3);
  assert.equal(stats.inbound_errors.TypeError, 1);
  assert.equal(stats.disposals, 1);
  assert.equal(stats.disposal_ms.length, 1);
  assert.equal(stats.isolate.true, 1);
  assert.equal(stats.begin_calls, 1);
  assert.equal(stats.begin_errors, 1);
  assert.equal(stats.request_calls, 1);
  assert.equal(stats.request_errors, 1);
  assert.equal(formatSafeStructuredLog(stats), JSON.stringify(stats));
  assert(!JSON.stringify(stats).includes(privateMarker));

  for (const [value, expected] of [
    [stats, stats],
    [{ ...stats, extra: privateMarker }, null],
    [{ ...stats, disposal_ms: [privateMarker] }, null],
    [null, null],
  ]) {
    const proc = Object.assign(new EventEmitter(), {
      connected: true,
      send(request) {
        assert.equal(request, "readback_stats");
        this.emit("message", { event: {} });
        if (value) this.emit("message", { readback_stats: value });
        else this.emit("disconnect");
      },
    });
    const diagnostics = {};
    await collectReadback(proc, diagnostics);
    assert.equal(diagnostics.readback, expected);
    assert.equal(proc.listenerCount("message"), 0);
    assert.equal(proc.listenerCount("disconnect"), 0);
  }
});

function observeRoute(now, consent) {
  return observeReadback({
    consent,
    route: routes.NativeVoiceCallRoute.prototype,
    gemini: gemini.GeminiLiveDuplexSession.prototype,
    echo: echo.ConfirmationEchoReference.prototype,
    now,
  });
}

// Same production scheduler, echo reference, output fence and session with
// and without observation. Stub only presentation, playback and transport.
async function exerciseOwnership(t, mode, observed) {
  let ms = 41;
  const observation = observed ? observeRoute(() => ms) : null;
  const calls = [];
  const { normal, route } = localVertex(t, undefined, {
    async executeToolCall(proposal, id) {
      return {
        tool: proposal.name,
        outcome: "ok",
        data: {
          proposal_ref: proposal.args.proposal_ref,
          confirmation_id: "conf_unit",
          authoritative_readback: privateMarker,
        },
        correlation_ref: id,
      };
    },
    async playConfirmationReadback(_result, _signal, meta) {
      const frame = Buffer.from(
        Array.from({ length: 160 }, (_, i) => (i % 2 ? 12 : 140)),
      );
      meta.onReadbackFrameTransmitted(frame);
      meta.onArmed(1);
      return true;
    },
    pbx: {
      sendAudio(_id, data, sent) {
        calls.push(data.length);
        if (mode === "throw") throw Error(privateMarker);
        if (mode !== "unknown") sent();
      },
      flush() {
        calls.push("flush");
      },
    },
  });
  const event = (kind, responseId, length) => {
    calls.push(kind);
    const result = route.handleDuplexEvent({
      kind,
      responseId,
      itemId: "unit",
      audio: Buffer.alloc(length, 255),
    });
    calls.push([result, !!route.completedReadback, route.activeResponseId]);
  };
  try {
    normal.calls({
      id: "present",
      name: "present_confirmation",
      args: { proposal_ref: "prop_unit" },
    });
    await drain();
    assert.ok(route.completedReadback);
    ms = 53;
    event("response_started", "one", 0);
    event("audio_output", "one", 117);
    if (route.completedReadback) {
      event("audio_output", "one", 203);
      ms = 62;
      if (mode === "overflow") {
        for (let i = 0; i < 3; i++) event("audio_output", "one", 80000);
        if (route.completedReadback) {
          event("response_started", "two", 0);
          event("audio_output", "two", 80000);
        }
      } else if (mode === "disconnect") normal.close();
      else if (mode === "other") route.clearConfirmationReadback();
      else {
        if (mode === "transfer") {
          const access = route.fence.issueAccess("worker");
          route.fence.transfer(access, "human", "agent");
        } else route.fence.localClear();
        route.handleInboundAudio(Buffer.alloc(160, 255));
      }
    }
    assert.equal(route.completedReadback, undefined);
    route.clearConfirmationReadback();
    await drain();
    return { calls, stats: observation?.stats };
  } finally {
    route.close();
    observation?.restore();
  }
}

test("readback creation, clear and capacity diagnostics preserve synchronous route ordering", async (t) => {
  const reserves =
    typeof echo.ConfirmationEchoReference.prototype.reserveFollowUp ===
    "function";
  for (const [mode, code] of Object.entries({
    overflow: 1,
    generation: 2,
    transfer: 3,
    disconnect: 3,
    unknown: 4,
    throw: 4,
    other: 5,
  })) {
    const plain = await exerciseOwnership(t, mode, false);
    const { calls, stats } = await exerciseOwnership(t, mode, true);
    assert.deepEqual(calls, plain.calls, mode);
    assert.equal(stats.created, 1, mode);
    assert.equal(stats.cleared, 1, mode);
    assert.equal(stats.playback_ms, 41);
    assert.equal(stats.clear_reasons[code - 1], 1, mode);
    const stopped = reserves && mode === "overflow";
    assert.equal(stats.capacity_stops, Number(stopped), mode);
    assert.deepEqual(
      stats.changes.map((c) => c.code),
      stopped ? [0, 6, 1] : [0, code],
      mode,
    );
    assert.deepEqual(stats.changes[0], {
      ms: 41,
      code: 0,
      frames: 0,
      provider_frames: 0,
    });
    assert.deepEqual(
      stats.changes.at(-1),
      {
        ms: code === 4 ? 53 : 62,
        code,
        frames: code === 4 ? 0 : code === 1 ? (stopped ? 1002 : 1502) : 2,
        provider_frames: code === 4 ? 1 : code === 1 ? (stopped ? 6 : 5) : 2,
      },
      mode,
    );
    assert(validReadbackStats(stats));
    assert(!formatSafeStructuredLog(stats).includes(privateMarker));
    for (const bad of [
      { code: 7 },
      { ms: -1 },
      { frames: 0.5 },
      { secret: privateMarker },
    ])
      assert(
        !validReadbackStats({
          ...stats,
          changes: [{ ...stats.changes[0], ...bad }],
        }),
      );
  }
});

// A real fork/IPC channel and the same publisher as the preload. No server,
// socket, worker entry point, signal handler or exit-time flush in this child.
for (const mode of ["timeout", "SIGTERM", "SIGKILL", "final"]) {
  test("readback IPC survives " + mode, { timeout: 10000 }, async (t) => {
    const proc = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
      import { publishReadback } from "./readback-ipc.mjs";
      import { observeReadback } from "./readback-observation.mjs";
      const noop = () => {};
      const gemini = {appendApplicationEvent:noop, requestConfirmationDecision:noop};
      const route = {handleInboundAudio:noop};
      const echo = {checkAnswerPacket:noop,canIsolateAnswer:noop,dispose:noop};
      const observation = observeReadback({route,echo,gemini});
      publishReadback(process, observation, 50);
      process.on("message", m => {
        if (m === "advance") route.handleInboundAudio();
      });
      gemini.appendApplicationEvent({event_type:"confirmation_readback_completed"});
    `,
      ],
      {
        cwd: new URL(".", import.meta.url),
        stdio: ["ignore", "ignore", "inherit", "ipc"],
      },
    );
    const diagnostics = {};
    watchReadback(proc, diagnostics);
    const exited = once(proc, "exit");
    t.after(async () => {
      if (proc.exitCode === null && proc.signalCode === null)
        proc.kill("SIGKILL");
      await exited;
    });
    const next = async () => {
      const [msg] = await once(proc, "message", { signal: t.signal });
      assert(validReadbackStats(msg.readback_snapshot));
      assert.equal(diagnostics.readback, msg.readback_snapshot);
    };
    await next();
    assert.equal(diagnostics.readback.completed, 1);
    assert.equal(diagnostics.readback.inbound, 0);
    proc.send("advance");
    // No change notification for a plain inbound packet. This update
    // must arrive via the periodic timer.
    do {
      await next();
    } while (diagnostics.readback.inbound === 0);
    const last = diagnostics.readback;
    assert.equal(last.inbound, 1);
    assert(last.snapshot_ms >= last.playback_ms);
    if (mode === "final") {
      await collectReadback(proc, diagnostics);
      assert.equal(diagnostics.readback_final, 1);
      assert.equal(diagnostics.readback.inbound, 1);
      assert(diagnostics.readback.snapshot_ms >= last.snapshot_ms);
      proc.disconnect();
      return;
    }
    if (mode === "timeout") {
      const abort = new AbortController();
      setTimeout(expireCall, 1, abort, proc);
      await once(abort.signal, "abort", { signal: t.signal });
    } else proc.kill(mode);
    const [, signal] = await exited;
    assert.equal(signal, mode === "timeout" ? "SIGKILL" : mode);
    await collectReadback(proc, diagnostics);
    assert.equal(diagnostics.readback_final, 0);
    assert.equal(diagnostics.readback.inbound, 1);
    assert(diagnostics.readback.snapshot_ms >= last.snapshot_ms);
  });
}

test("readback IPC coalesces writes off the media stack and rejects malformed replacements", async (t) => {
  const observation = observeRoute();
  t.after(observation.restore);
  const sent = [];
  const channel = Object.assign(new EventEmitter(), {
    connected: true,
    send(message, cb) {
      sent.push({ message: structuredClone(message), cb });
      return false;
    },
  });
  const stop = publishReadback(channel, observation, 60000);
  t.after(stop);
  const event = { event_type: "confirmation_readback_completed" };
  // Use a real Gemini session to drive the completion notification.
  const { session: actual } = localVertex(t);
  actual.appendApplicationEvent(event);
  assert.equal(sent.length, 0);
  await drain();
  assert.equal(sent.length, 1);
  for (let i = 0; i < 100; i++) observation.onChange();
  await drain();
  assert.equal(sent.length, 1);
  sent[0].cb();
  await drain();
  assert.equal(sent.length, 2);
  const diagnostics = {};
  const parent = Object.assign(new EventEmitter(), {
    connected: true,
    send() {
      this.emit("message", {
        readback_stats: { ...observation.stats, extra: privateMarker },
      });
    },
  });
  watchReadback(parent, diagnostics);
  parent.emit("message", sent[0].message);
  parent.emit("message", {
    readback_snapshot: { ...observation.stats, changes: [privateMarker] },
  });
  await collectReadback(parent, diagnostics);
  assert.equal(diagnostics.readback_final, 0);
  assert.equal(diagnostics.readback, sent[0].message.readback_snapshot);
  parent.emit("disconnect");
  assert.equal(parent.listenerCount("message"), 0);
  channel.send = () => {
    throw Error(privateMarker);
  };
  sent[1].cb(Error(privateMarker));
  observation.onChange();
  await drain();
  assert(!JSON.stringify(observation.stats).includes(privateMarker));
});

test("readback times use first answer send and socket arrival, including rejected responses", async (t) => {
  let ms = 12;
  const readback = observeRoute(() => ms);
  t.after(readback.restore);
  const live = {},
    diagnostics = {};
  const sent = answerStartObserver(live, diagnostics, () => ms);
  const { session, normal, confirmation } = localVertex(t, (Socket) =>
    observeVertex(Socket, {
      endpoint,
      contracts,
      readback,
      publish() {},
      stop() {
        assert.fail("unexpected stop");
      },
    }),
  );
  const response = {
    name: "respond_to_confirmation",
    id: "test",
    args: { decision: privateMarker },
  };
  sent();
  normal.calls(response);
  session.appendApplicationEvent({
    event_type: "confirmation_readback_completed",
  });
  await drain();
  assert.equal(diagnostics.answer_start_ms, null);
  assert.equal(readback.stats.respond_ms, null);
  assert.equal(readback.stats.playback_ms, 12);
  ms = 22;
  live.answer = {};
  sent();
  ms = 33;
  sent();
  const child = await confirmation();
  child.calls(response);
  ms = 44;
  normal.calls(response);
  ms = 55;
  await drain();
  assert.equal(diagnostics.answer_start_ms, 22);
  assert.equal(readback.stats.respond_ms, 33);
  assert(!formatSafeStructuredLog(readback.stats).includes(privateMarker));
});

test("readback preserves the actual follow-up result and optional reservation release by identity", (t) => {
  const proto = echo.ConfirmationEchoReference.prototype;
  const record = t.mock.method(proto, "recordFollowUp");
  const reserve =
    proto.reserveFollowUp && t.mock.method(proto, "reserveFollowUp");
  const observation = observeRoute();
  t.after(observation.restore);
  const reference = new echo.ConfirmationEchoReference();
  const frame = Buffer.from(
    Array.from({ length: 160 }, (_, i) => (i % 2 ? 12 : 140)),
  );
  reference.recordSent(frame);
  const release = reference.reserveFollowUp?.("one", 160);
  if (reserve) {
    assert.equal(reserve.mock.callCount(), 1);
    assert.equal(typeof release, "function");
    assert.equal(release, reserve.mock.calls[0].result);
  } else assert.equal(reference.reserveFollowUp, undefined);
  const recorded = reference.recordFollowUp("one", frame);
  assert.equal(record.mock.callCount(), 1);
  assert.equal(recorded, record.mock.calls[0].result);
  assert.equal(recorded, true);
  release?.();
  reference.dispose();
});

// Replace the UDP peer and WS send boundary only. Run the actual loopback
// FIFO, packetizer and caller capture, with independently delayed delivery.
function pacedLeg(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let elapsed = 0;
  const now = () => elapsed;
  t.mock.method(performance, "now", now);
  const core = new AriLoopbackProtocolCore({
    ariUsername: "unit",
    ariPassword: "unit",
    stasisAppName: "test",
  });
  const id = core.handleAriHttpRequest({
    method: "POST",
    path: "/ari/channels/externalMedia",
    query: { app: "test", format: "ulaw", data: "session" },
    authHeader: "Basic " + Buffer.from("unit:unit").toString("base64"),
  }).body.channelvars.MEDIA_WEBSOCKET_CONNECTION_ID;
  const rx = capture(),
    packets = [],
    replies = [];
  let disabled = false;
  const playback = paceReturnAudio(
    {
      ariServer: { core },
      setNoReturnMode(value) {
        disabled = value;
      },
    },
    rx,
    (packet) => packets.push(packet),
    now,
  );
  t.after(playback.stop);
  assert(disabled && core.externalPlaybackPacing);
  core.mediaSockets.set(id, { sendText: (text) => replies.push(text) });
  core.emit("media_ws_connected", { connectionId: id });
  const frame = (value) => core.handleWorkerMediaFrame(id, value);
  return {
    rx,
    playback,
    packets,
    replies,
    frame,
    tick(ms) {
      elapsed += ms;
      t.mock.timers.tick(ms);
    },
    close() {
      core.closeMediaConnection(id);
    },
  };
}
const markerA = "aaaaaaaa-1111-4111-8111-111111111111";
const markerB = "bbbbbbbb-1111-4111-8111-111111111111";
// The Worker sends this pair after a summary. A lone STOP is refused.
const mark = (frame, id) => {
  frame("START_MEDIA_BUFFERING");
  frame("STOP_MEDIA_BUFFERING " + id);
};

test("paced RTP waits for the UA to receive and play all 1250 packets, drains once per WS message", (t) => {
  const { rx, playback, packets, replies, frame, tick } = pacedLeg(t);
  const bytes = Buffer.alloc(200000, 55);
  frame(bytes);
  mark(frame, markerA);
  frame(Buffer.alloc(80, 56));
  mark(frame, markerB);
  tick(26000); // A local timer or send-based drain would be wrong here.
  assert.equal(rx.count, 0);
  assert.equal(packets.length, 1);
  assert.deepEqual(replies, []);
  for (let i = 0; i < 1250; i++) {
    assert.equal(packets.length, i + 1);
    playback.receive(packets[i]);
    tick(19);
    assert(!playback.drained);
    assert.equal(playback.stats.drained_messages, 0);
    assert.equal(replies.length, 0);
    tick(1);
  }
  assert.equal(playback.stats.drained_messages, 1);
  assert.equal(playback.stats.first_marker_ms, 51000);
  assert.equal(playback.stats.first_marker_rx, 1250);
  assert.deepEqual(rx.since(0), bytes);
  assert.deepEqual(replies, ["MEDIA_BUFFERING_COMPLETED " + markerA]);
  playback.receive(packets[1250]);
  tick(9);
  assert(!playback.drained);
  tick(1);
  assert(playback.drained);
  assert.equal(rx.summary().lost, false);
  assert.equal(playback.stats.drained_messages, 2);
  assert.equal(playback.stats.markers, 2);
  assert.deepEqual(
    replies,
    [markerA, markerB].map((id) => "MEDIA_BUFFERING_COMPLETED " + id),
  );
});

test("paced RTP cancels unsent packets and stale markers on FLUSH, even with an old packet in flight", (t) => {
  const { rx, playback, packets, replies, frame, tick, close } = pacedLeg(t);
  frame(Buffer.alloc(3200, 55));
  mark(frame, markerA);
  frame("FLUSH_MEDIA");
  frame(Buffer.alloc(160, 56));
  mark(frame, markerB);
  assert.equal(packets.length, 1);
  playback.receive(packets[0]);
  tick(20);
  assert.deepEqual(replies, []);
  assert.equal(packets.length, 2);
  playback.receive(packets[0]);
  playback.receive(packets[1]);
  tick(20);
  assert.deepEqual(replies, ["MEDIA_BUFFERING_COMPLETED " + markerB]);
  assert.deepEqual(rx.since(1), Buffer.alloc(160, 56));
  assert.equal(playback.stats.cancelled_messages, 1);
  frame(Buffer.alloc(320, 57));
  mark(frame, markerA);
  playback.receive(packets[2]);
  close();
  tick(1000);
  assert.equal(packets.length, 3);
  assert.equal(playback.stats.cancelled_messages, 2);
  assert.equal(playback.stats.drained_messages, 1);
  assert.equal(replies.length, 1);
});

test("paced RTP treats #4920 idle-clock 0xff silence frames as drained while blocking on audible frames", (t) => {
  const { rx, playback, packets, frame, tick } = pacedLeg(t);
  const idleSilence = Buffer.alloc(160, 0xff);
  const speech = Buffer.alloc(160, 55);
  frame(idleSilence);
  assert.equal(playback.drained, true);
  playback.receive(packets[0]);
  tick(20);
  assert.equal(playback.drained, true);
  frame(speech);
  assert.equal(playback.drained, false);
  playback.receive(packets[1]);
  tick(19);
  assert.equal(playback.drained, false);
  tick(1);
  assert.equal(playback.drained, true);
  frame(idleSilence);
  assert.equal(playback.drained, true);
  assert.equal(rx.count, 2);
});

test("paced RTP counts a single in-flight packet arriving after hangup stop without double-counting duplicates", (t) => {
  const { rx, playback, packets, replies, frame, tick } = pacedLeg(t);
  frame(Buffer.alloc(320, 0xff));
  mark(frame, markerA);
  assert.equal(packets.length, 1);
  assert.equal(playback.stats.forwarded, 1);
  assert.equal(rx.count, 0);
  // Repeated stop() calls simulate hangup + closeMediaConnection.
  playback.stop();
  playback.stop();
  const wrong = Buffer.from(packets[0]);
  wrong[wrong.length - 1] ^= 0xff;
  playback.receive(wrong);
  assert.equal(rx.count, 0);
  playback.receive(packets[0]);
  assert.equal(rx.count, 1);
  assert.equal(rx.summary().packets, playback.stats.forwarded);
  assert.equal(rx.summary().lost, false);
  assert.equal(playback.drained, true);
  assert.equal(playback.stats.drained_messages, 0);
  assert.equal(replies.length, 0);
  tick(1000);
  assert.equal(packets.length, 1);
  assert.equal(playback.stats.forwarded, 1);
  assert.equal(replies.length, 0);
  // Duplicate delivery after stop() is not double-counted.
  playback.receive(packets[0]);
  assert.equal(rx.count, 1);
  assert.equal(rx.summary().packets, 1);
});

test("paced RTP ignores a duplicate packet after hangup stop when already received before stop", (t) => {
  const { rx, playback, packets, frame } = pacedLeg(t);
  frame(Buffer.alloc(160, 55));
  assert.equal(playback.stats.forwarded, 1);
  playback.receive(packets[0]);
  assert.equal(rx.count, 1);
  playback.stop();
  playback.receive(packets[0]);
  assert.equal(rx.count, 1);
  assert.equal(rx.summary().packets, playback.stats.forwarded);
});

test("paced RTP still reports a mismatch when an in-flight packet at hangup is genuinely lost", (t) => {
  const { rx, playback, frame } = pacedLeg(t);
  frame(Buffer.alloc(160, 0xff));
  assert.equal(playback.stats.forwarded, 1);
  playback.stop();
  assert.equal(playback.stats.forwarded, 1);
  assert.equal(rx.count, 0);
  assert.notEqual(rx.summary().packets, playback.stats.forwarded);
});

test("paced RTP counts an in-flight packet arriving after closeMediaConnection without double-counting", (t) => {
  const { rx, playback, packets, frame, close } = pacedLeg(t);
  frame(Buffer.alloc(160, 55));
  assert.equal(playback.stats.forwarded, 1);
  close();
  playback.receive(packets[0]);
  assert.equal(rx.count, 1);
  assert.equal(rx.summary().packets, playback.stats.forwarded);
  playback.receive(packets[0]);
  assert.equal(rx.count, 1);
});

test("present_confirmation replies separate the busy gate from real presentations, timed against the readback start", async (t) => {
  let ms = 10;
  const readback = observeRoute(() => ms);
  t.after(readback.restore);
  const trace = diagnostics(contracts, readback);
  let finish, transmit;
  const { normal } = localVertex(t, trace.wrap, {
    async executeToolCall(proposal, id) {
      return {
        tool: proposal.name,
        outcome: "ok",
        data: {
          proposal_ref: proposal.args.proposal_ref,
          confirmation_id: "conf_unit",
          authoritative_readback: privateMarker,
        },
        correlation_ref: id,
      };
    },
    async playConfirmationReadback(_result, _signal, meta) {
      transmit = () => meta.onReadbackFrameTransmitted(Buffer.alloc(160, 12));
      await new Promise((resolve) => {
        finish = resolve;
      });
      meta.onArmed(1);
      return true;
    },
  });
  const present = async (id) => {
    normal.calls({
      id,
      name: "present_confirmation",
      args: { proposal_ref: "prop_unit" },
    });
    await drain();
  };
  await present("first");
  ms = 20;
  await present("before-start");
  ms = 30;
  transmit();
  ms = 40;
  transmit();
  await present("playing");
  assert.equal(readback.active(), false);
  ms = 50;
  finish();
  await drain();
  assert.equal(readback.active(), true);
  ms = 60;
  await present("finished");
  normal.calls(locationCall("elsewhere", complete));
  await drain();
  const rows = trace.rows();
  assert.deepEqual(
    rows.slice(0, 4).map(({ busy, at_ms }) => [busy, at_ms]),
    [
      [false, 10],
      [true, 20],
      [true, 40],
      [true, 60],
    ],
  );
  assert.equal(rows.length, 5);
  assert(!Object.hasOwn(rows[4], "busy") && !Object.hasOwn(rows[4], "at_ms"));
  const { stats } = readback;
  assert.equal(stats.starts, 1);
  assert.deepEqual(stats.start_ms, [30]);
  assert.equal(stats.completed, 1);
  assert.equal(stats.playback_ms, 50);
  assert(validReadbackStats(stats));
  assert(formatSafeStructuredLog(stats) === JSON.stringify(stats));
});

test("a present_confirmation reply without readback timing or an observed send is never reported as zero", async (t) => {
  const trace = diagnostics();
  const { normal } = localVertex(t, trace.wrap, {
    executeToolCall: (proposal, id) =>
      id.endsWith("unanswered")
        ? new Promise(() => {})
        : Promise.resolve({
            tool: proposal.name,
            outcome: "rejected",
            data: {},
            correlation_ref: id,
          }),
  });
  normal.calls({
    id: "rejected",
    name: "present_confirmation",
    args: { proposal_ref: "prop_rejected" },
  });
  await drain();
  normal.calls({
    id: "unanswered",
    name: "present_confirmation",
    args: { proposal_ref: "prop_unanswered" },
  });
  await drain();
  const [rejected, unanswered] = trace.rows();
  assert.equal(rejected.busy, false);
  assert.equal(rejected.at_ms, null);
  assert.equal(unanswered.response, "none");
  assert(!Object.hasOwn(unanswered, "busy"));
});

test("receipt counts only successful main wire recovery sends, including before readback", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const readback = observeRoute();
  t.after(readback.restore);
  const { normal, session, confirmation } = localVertex(t, (Socket) =>
    observeVertex(Socket, {
      endpoint,
      contracts,
      readback,
      publish() {},
      stop() {
        assert.fail("unexpected stop");
      },
    }),
  );
  const { stats } = readback;
  let changes = 0;
  readback.onChange = () => changes++;
  session.enableEmptyTurnRecovery(() => true);
  normal.frame({ serverContent: { turnComplete: true } });
  await drain();
  t.mock.timers.tick(2999);
  assert.equal(stats.empty_turn_nudges, 0);
  t.mock.timers.tick(1);
  assert.equal(stats.empty_turn_nudges, 1);
  assert.equal(changes, 2); // The empty turn, then the prompt.
  assert(!readback.active());
  session.appendApplicationEvent({
    event_type: "confirmation_readback_completed",
    public_projection: { privateMarker },
  });
  session.appendApplicationEvent({
    event_type: "confirmation_answer_discarded",
  });
  session.appendApplicationEvent({
    event_type: "confirmation_answer_retry_limit",
  });
  session.appendApplicationEvent({
    event_type: "confirmation_handoff_requested",
  });
  session.appendApplicationEvent({
    event_type: "confirmation_handoff_unavailable",
  });
  const child = await confirmation();
  const reask = normal.sent.find((data) =>
    data.includes("[CONFIRMATION_ANSWER_DISCARDED]"),
  );
  assert(reask);
  child.send(reask);
  normal.failSend = true;
  assert.throws(() => normal.send(reask));
  assert.equal(stats.confirmation_reasks, 1);
  assert.equal(stats.confirmation_retry_limits, 1);
  assert.equal(stats.confirmation_handoffs, 1);
  assert.equal(stats.confirmation_handoffs_unavailable, 1);
  assert(validReadbackStats(stats));
  assert(!formatSafeStructuredLog(stats).includes(privateMarker));
});

const audioFrame = (extra) => ({
  serverContent: {
    modelTurn: {
      parts: [
        { inlineData: { mimeType: "audio/pcm;rate=24000", data: "AAAAAAAA" } },
      ],
    },
    ...extra,
  },
});

test("every main turn boundary and empty-turn prompt keeps its time, interruption and later model output", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let ms = 0;
  const readback = observeRoute(() => ms);
  t.after(readback.restore);
  const { normal, session, confirmation } = localVertex(
    t,
    diagnostics(contracts, readback).wrap,
  );
  const { stats } = readback;
  session.enableEmptyTurnRecovery(() => true);
  const at = async (time, value) => {
    ms = time;
    normal.frame(value);
    await drain();
  };
  const boundary = { serverContent: { turnComplete: true } };
  await at(100, audioFrame());
  await at(200, boundary);
  await at(300, audioFrame());
  await at(310, { serverContent: { interrupted: true } });
  await at(320, boundary);
  // Text alone is not output. The caller heard nothing.
  await at(400, {
    serverContent: {
      modelTurn: { parts: [{ text: privateMarker }] },
      turnComplete: true,
    },
  });
  ms = 3400;
  t.mock.timers.tick(3000);
  assert.deepEqual(stats.nudges, [{ ms: 3400, output_ms: null }]);
  await at(3500, boundary);
  ms = 6500;
  t.mock.timers.tick(3000);
  await at(6600, {
    toolCall: { functionCalls: [locationCall("after", complete)] },
  });
  await at(6700, audioFrame({ turnComplete: true }));
  // The isolated decision socket is not the conversation.
  const child = await confirmation();
  child.frame(audioFrame({ turnComplete: true }));
  await drain();
  assert.deepEqual(stats.turns, [
    { ms: 200, interrupted: 0, output: 1, tools: 0 },
    { ms: 320, interrupted: 1, output: 1, tools: 0 },
    { ms: 400, interrupted: 0, output: 0, tools: 0 },
    { ms: 3500, interrupted: 0, output: 0, tools: 0 },
    { ms: 6700, interrupted: 0, output: 1, tools: 1 },
  ]);
  assert.deepEqual(stats.nudges, [
    { ms: 3400, output_ms: null },
    { ms: 6500, output_ms: 6600 },
  ]);
  assert.equal(stats.empty_turn_nudges, 2);
  assert.equal(stats.dropped_rows, 0);
  assert(validReadbackStats(stats));
  assert.equal(formatSafeStructuredLog(stats), JSON.stringify(stats));
  assert(!JSON.stringify(stats).includes(privateMarker));
  for (const bad of [
    { turns: [{ ms: 1, interrupted: 2, output: 0, tools: 0 }] },
    { turns: [{ ms: 1, interrupted: 0, output: true, tools: 0 }] },
    { turns: [{ ms: 1, interrupted: 0, output: 0 }] },
    { nudges: [{ ms: 1, output_ms: privateMarker }] },
    { nudges: [{ ms: 1 }] },
    { turns: Array(201).fill(stats.turns[0]) },
  ])
    assert(!validReadbackStats({ ...stats, ...bad }));
});

test("output that arrived before an empty-turn prompt never counts as its answer, and long lists report what they drop", () => {
  const { stats, frame, nudged, restore } = observeRoute(() => 0);
  try {
    nudged(5, 50);
    frame({ seq: 5, at: 49, produced: true });
    assert.equal(stats.nudges[0].output_ms, null);
    frame({ seq: 6, at: 51, produced: true });
    frame({ seq: 7, at: 52, produced: true });
    assert.equal(stats.nudges[0].output_ms, 51);
    for (let i = 0; i < 203; i++)
      frame({ seq: 8 + i, at: i, content: { turnComplete: true } });
    assert.equal(stats.turns.length, 200);
    assert.equal(stats.turns.at(-1).ms, 202);
    assert.equal(stats.dropped_rows, 3);
    assert(validReadbackStats(stats));
  } finally {
    restore();
  }
});

// The production route, scheduler and Gemini session. Only presentation, the
// player and the readback deadline are local.
async function exerciseReadbackEnd(t, mode, observed) {
  let ms = 10;
  const readback = observed ? observeRoute(() => ms) : undefined;
  const deadline = new AbortController();
  const timeouts = t.mock.method(AbortSignal, "timeout", (delay) =>
    delay > 30_000 ? deadline.signal : new AbortController().signal,
  );
  const events = [];
  const seen = {};
  const options = {
    async executeToolCall(proposal, id) {
      return {
        tool: proposal.name,
        outcome: "ok",
        data: {
          proposal_ref: proposal.args.proposal_ref,
          confirmation_id: "conf_unit",
          authoritative_readback: privateMarker,
        },
        correlation_ref: id,
      };
    },
    playConfirmationReadback(result, signal, meta) {
      seen.args = arguments.length;
      seen.text = result.data.authoritative_readback;
      return new Promise((resolve, reject) => {
        seen.finish = (value) => {
          if (value) meta.onArmed(1);
          resolve(value);
        };
        signal.addEventListener("abort", () => reject(signal.reason), {
          once: true,
        });
      });
    },
  };
  const { normal, route, session } = localVertex(t, undefined, options);
  const append = session.appendApplicationEvent;
  session.appendApplicationEvent = function (event) {
    events.push(event.event_type);
    return append.call(this, event);
  };
  try {
    normal.calls({
      id: "present",
      name: "present_confirmation",
      args: { proposal_ref: "prop_unit" },
    });
    await drain();
    ms = 20;
    const expire = () =>
      deadline.abort(new DOMException(privateMarker, "TimeoutError"));
    if (mode === "timeout") expire();
    else if (mode === "barge") route.handleBargeIn(true);
    else if (mode === "disconnect") normal.close();
    else if (mode === "superseded")
      normal.calls({
        id: "agent",
        name: "request_handoff",
        args: {
          initiated_by: "customer_request",
          reason_summary: "unit",
          customer_goal: "unit",
        },
      });
    else if (mode === "declined") seen.finish(false);
    else if (mode === "custom") deadline.abort(privateMarker);
    else if (mode === "completed") seen.finish(true);
    ms = 30;
    await drain();
    ms = 40;
    if (mode === "completed") expire();
    return {
      events,
      seen: { args: seen.args, text: seen.text },
      completed: !!route.completedReadback,
      ...(readback && { stats: readback.stats }),
    };
  } finally {
    route.close();
    readback?.restore();
    timeouts.mock.restore();
  }
}

test("each readback keeps why it ended and whether the worker played it again, without changing the route", async (t) => {
  const interruptedEvent = "confirmation_readback_interrupted";
  const completedEvent = "confirmation_readback_completed";
  const row = (begin_ms, end_ms, abort = "none", abort_ms = null) => ({
    begin_ms,
    end_ms,
    completed: 0,
    abort,
    abort_ms,
  });
  // This test's deadline signal stays aborted, so the second attempt ends at
  // once and the worker asks for a human.
  const twice = (abort) => ({
    attempts: [row(10, 30, abort, 20), row(30, 30, abort, 30)],
    events: ["confirmation_readback_handoff_requested"],
    failed: 2,
    retries: 1,
  });
  for (const [mode, expected] of Object.entries({
    timeout: twice("TimeoutError"),
    custom: twice("other"),
    // The second attempt is still playing when the call ends.
    declined: {
      attempts: [row(10, 30), row(30, null, "AbortError", 40)],
      failed: 1,
      retries: 1,
    },
    // The caller took the turn. The model answers, nothing is played again.
    barge: {
      attempts: [row(10, 30, "caller_spoke", 20)],
      events: [interruptedEvent],
    },
    superseded: {
      attempts: [row(10, 30, "superseded", 20)],
      events: [interruptedEvent],
    },
    // A retired connection gets no event, so the end stays unknown.
    disconnect: { attempts: [row(10, null, "AbortError", 20)] },
    // The same deadline firing after a finished readback is not an abort.
    completed: {
      attempts: [{ ...row(10, 30), completed: 1 }],
      events: [completedEvent],
    },
  })) {
    const plain = await exerciseReadbackEnd(t, mode, false);
    const { stats, ...actual } = await exerciseReadbackEnd(t, mode, true);
    assert.deepEqual(actual, plain, mode);
    const { attempts, events = [], failed = 0, retries = 0 } = expected;
    assert.deepEqual(actual.events, events, mode);
    assert.deepEqual(stats.attempts, attempts, mode);
    assert.deepEqual([stats.failed, stats.retries], [failed, retries], mode);
    assert.deepEqual(stats.failed_ms, Array(failed).fill(30), mode);
    const interrupted = Number(events[0] === interruptedEvent);
    assert.equal(stats.interrupted, interrupted, mode);
    assert.deepEqual(stats.interrupted_ms, Array(interrupted).fill(30), mode);
    assert.equal(stats.completed, Number(events[0] === completedEvent), mode);
    assert(validReadbackStats(stats));
    assert(!formatSafeStructuredLog(stats).includes(privateMarker));
    assert(
      !validReadbackStats({
        ...stats,
        attempts: [{ ...stats.attempts[0], abort: privateMarker }],
      }),
    );
  }
});

test("the worker's own sentences pass through the readback player unrecorded", async () => {
  const route = {
    handleDuplexEvent() {},
    handleInboundAudio() {},
    clearConfirmationReadback() {},
    readbackFailed() {},
    presentAgain() {},
  };
  const echo = {
    recordFollowUp() {},
    checkAnswerPacket() {},
    canIsolateAnswer() {},
    dispose() {},
  };
  const gemini = {
    appendApplicationEvent() {},
    requestConfirmationDecision() {},
  };
  const { stats } = observeReadback({ route, echo, gemini });
  const played = [];
  const target = Object.assign(Object.create(route), {
    duplexSession: gemini,
    options: {
      playConfirmationReadback(...args) {
        played.push(args);
        return "same result";
      },
    },
  });
  target.handleDuplexEvent({ kind: "tool_proposal" });
  const play = target.options.playConfirmationReadback;
  const signal = new AbortController().signal;
  const notice = [{}, signal, { notice: privateMarker }];
  assert.equal(play(...notice), "same result");
  assert.deepEqual(stats.attempts, []);
  assert.equal(play({}, signal, {}), "same result");
  assert.equal(stats.attempts.length, 1);
  assert.deepEqual(played[0], notice);
});

test("a prompt is answered only by a later, complete and audible turn of the main model", async (t) => {
  let ms = 0;
  const readback = observeRoute(() => ms);
  t.after(readback.restore);
  const trace = diagnostics(contracts, readback);
  const { normal, session, confirmation } = localVertex(t, trace.wrap);
  const live = { received: () => 7 };
  const follow = followPrompts(live);
  let read = 0;
  const latest = async () => {
    await drain();
    for (; read < trace.messages.length; read++)
      if (trace.messages[read].socket === 1) follow(trace.messages[read]);
    return live.prompts.at(-1);
  };
  const boundary = { serverContent: { turnComplete: true } };
  const send = (event_type) => session.appendApplicationEvent({ event_type });
  normal.frame(audioFrame());
  assert.equal(await latest(), undefined);
  ms = 5;
  send("confirmation_answer_discarded");
  // Already speaking when it was asked. This turn is not the question.
  normal.frame(audioFrame());
  normal.frame(boundary);
  assert.deepEqual(await latest(), {
    id: 1,
    kind: "reask",
    ms: 5,
    spoken_from: null,
    spoken: false,
  });
  // Neither is an empty turn, text alone, or a question that was cut off.
  normal.frame(boundary);
  normal.frame({
    serverContent: { modelTurn: { parts: [{ text: privateMarker }] } },
  });
  normal.frame(boundary);
  assert.equal((await latest()).spoken_from, null);
  normal.frame(audioFrame());
  normal.frame({ serverContent: { interrupted: true } });
  normal.frame(boundary);
  assert.equal((await latest()).spoken, false);
  // An empty-turn reminder still asks for the same question.
  session.sendClientText("[EMPTY_TURN] " + privateMarker, true);
  normal.frame(audioFrame());
  assert.equal((await latest()).spoken_from, 7);
  assert.equal((await latest()).spoken, false);
  const child = await confirmation();
  child.frame(audioFrame({ turnComplete: true }));
  assert.equal((await latest()).spoken, false);
  normal.frame(boundary);
  assert.equal((await latest()).spoken, true);
  // Every prompt of this candidate that makes the model speak. A new one
  // without a kind here would leave the caller and the receipt guessing.
  const kinds = {
    confirmation_answer_discarded: "reask",
    confirmation_answer_retry_limit: "last_prompt",
    confirmation_handoff_requested: "handoff",
    confirmation_handoff_unavailable: "handoff_unavailable",
    confirmation_readback_retrying: "readback_retry",
    confirmation_readback_handoff_requested: "readback_handoff",
    confirmation_readback_handoff_unavailable: "readback_handoff_unavailable",
    call_silent: "silence",
    call_handoff_requested: "call_handoff",
    call_handoff_unavailable: "call_handoff_unavailable",
    connection_restored: "restored",
  };
  const source = readFileSync(
    "apps/voice-media-worker/src/providers/native-voice/spoken-event-prompts.ts",
    "utf8",
  );
  const [, table] = /const PROMPTS[^=]*= \{\n([\s\S]*?)\n\};/.exec(source);
  assert.deepEqual(
    [...table.matchAll(/^ {2}([a-z_]+):/gm)].map(([, event]) => event).sort(),
    Object.keys(kinds).sort(),
  );
  for (const [event, kind] of Object.entries(kinds).slice(1)) {
    send(event);
    assert.equal((await latest()).kind, kind);
  }
  session.relayConfirmationResult({ outcome: "ok", data: { privateMarker } });
  assert.equal((await latest()).kind, "result");
  // Ordinary events do not ask the model to speak.
  send("confirmation_readback_completed");
  assert.equal(live.prompts.length, 12);
  const summary = answerSummary(live);
  assert.deepEqual(
    [summary.given, summary.reasks, summary.last_prompts],
    [0, 1, 1],
  );
  // After an unusable answer, a failed summary and a silent call.
  assert.equal(summary.handoffs, 3);
  assert.equal(summary.handoffs_unavailable, 3);
  assert(!JSON.stringify(trace.messages).includes(privateMarker));
});

test("each isolated judgment keeps its times, decision and transcription length, never the words", async (t) => {
  let ms = 10;
  const readback = observeRoute(() => ms);
  t.after(readback.restore);
  const trace = diagnostics(contracts, readback);
  const { confirmation } = localVertex(t, trace.wrap);
  const child = await confirmation();
  const at = async (time, value) => {
    ms = time;
    child.frame(value);
    await drain();
  };
  await at(20, { serverContent: { inputTranscription: { text: "不要" } } });
  await at(30, {
    toolCall: {
      functionCalls: [
        {
          id: "d",
          name: "respond_to_confirmation",
          args: { proposal_ref: "prop_unit", decision: "confirm" },
        },
      ],
    },
  });
  await at(40, { serverContent: { turnComplete: true } });
  await at(50, {
    inputTranscription: { text: privateMarker, finished: true },
  });
  ms = 60;
  child.close();
  await drain();
  const judged = trace.messages.filter((msg) => msg.judgment);
  const request = {
    role: "confirmation",
    decision: "unclear",
    outcome: "ok",
    error_code: null,
  };
  const row = {
    socket: 2,
    opened_ms: 10,
    audio_start_ms: 10,
    audio_end_ms: 10,
    calls: [{ ms: 30, decision: "confirm" }],
    transcriptions: [
      {
        ms: 20,
        chars: 2,
        finished: false,
        shape: transcriptShape("不要"),
      },
      {
        ms: 50,
        chars: privateMarker.length,
        finished: true,
        shape: transcriptShape("不要" + privateMarker),
      },
    ],
    transcriptions_dropped: 0,
    turn_complete_ms: 40,
    closed_ms: 60,
    api: { ms: 55, decision: "unclear", outcome: "ok", error_code: null },
    lowered: true,
  };
  assert.deepEqual(judgmentRows(judged, [{ ...request, ms: 55 }]), [row]);
  // A main-session call or an earlier request is not this judgment's result.
  for (const other of [
    { ...request, ms: 55, role: "dialogue" },
    { ...request, ms: 29 },
  ])
    assert.deepEqual(judgmentRows(judged, [other]), [
      { ...row, api: null, lowered: null },
    ]);
  assert.equal(
    judgmentRows(judged, [{ ...request, ms: 55, decision: "confirm" }])[0]
      .lowered,
    false,
  );
  // A request after the next judgment's call belongs to that one.
  const later = [
    ...judged,
    { socket: 3, judgment: { kind: "opened", ms: 70 } },
    { socket: 3, judgment: { kind: "call", ms: 80, decision: "reject" } },
  ];
  const [first, second] = judgmentRows(later, [
    { ...request, ms: 85, decision: "reject" },
  ]);
  assert.equal(first.api, null);
  assert.equal(second.api.decision, "reject");
  assert.equal(second.lowered, false);
  const many = Array.from({ length: 43 }, () => judged[3]);
  assert.equal(judgmentRows(many, [])[0].transcriptions_dropped, 3);
  assert(!JSON.stringify(trace.messages).includes(privateMarker));
  assert(!JSON.stringify(trace.messages).includes("不要"));
});

// Run 28, B01: every answer was judged a consent, but its transcription of 14
// characters was not one. The receipt could not say in which way.
test("a transcription leaves its kind of text and never the text", () => {
  const none = {
    tags: 0,
    han: 0,
    latin: 0,
    other_letters: 0,
    digits: 0,
    marks: 0,
    spaces: 0,
  };
  for (const [text, shape] of [
    ["好，照这样。", { han: 4, marks: 2, words: "answer" }],
    [
      "<noise> 好，照這樣。",
      { tags: 1, han: 4, marks: 2, spaces: 1, words: "answer" },
    ],
    [
      "हाँ, ऐसे ही है",
      { other_letters: 10, marks: 1, spaces: 3, words: "other" },
    ],
    [
      "ok 好 照這樣 1",
      { latin: 2, han: 4, digits: 1, spaces: 3, words: "answer_and_more" },
    ],
    ["不要，先不用", { han: 5, marks: 1, words: "answer" }],
    ["好，找這樣", { han: 4, marks: 1, words: "other" }],
    ["", { words: "other" }],
  ])
    assert.deepEqual(transcriptShape(text), { ...none, ...shape }, text);
});

const receiptOf = (id) =>
  JSON.parse(
    gunzipSync(
      readFileSync(new URL(`receipts/${id}.json.gz`, import.meta.url)),
    ),
  );

test("the recorded refusal of run 28 passes and its consent call still fails", () => {
  const [consent, refusal] = receiptOf(51586795933).calls;
  assert.equal(refusal.decision.role, "dialogue");
  assert.equal(verdict(refusal), true);
  assert.equal(verdict(consent), false);
  // Nothing else may stand in for the caller's own refusal.
  const late = refusal.answers.answers[0].start_ms + 60_000;
  assert.equal(
    verdict({
      ...refusal,
      answers: { ...refusal.answers, answers: [{ start_ms: late }] },
    }),
    false,
  );
});

test("a receipt becomes the script of its model, with the recorded order, choices and intervals", () => {
  const [consent, refusal] = scriptsFrom(receiptOf(51586795933));
  const names = ({ steps }) =>
    steps.map(({ kind, tool, mode, decision, question }) =>
      [kind, tool ?? question, mode ?? decision].filter(Boolean).join(":"),
    );
  assert.deepEqual(names(consent), [
    "say:pickup",
    "call:resolve_location:search",
    "say:pickup",
    "call:resolve_location:search",
    "say:route",
    "cut",
    "call:resolve_location:search",
    "say:dropoff",
    "call:resolve_location:select",
    "say:affirm",
    "call:resolve_location:select",
    "call:resolve_location:select",
    "call:prepare_booking",
    "call:present_confirmation",
    "say",
    "call:respond_to_confirmation:confirm",
    "say",
    "say",
    "call:respond_to_confirmation:confirm",
    "say",
    "say",
    "call:respond_to_confirmation:confirm",
    "say",
    "call:present_confirmation",
  ]);
  assert.deepEqual(names(refusal), [
    "say:pickup",
    "call:resolve_location:search",
    "say:route",
    "cut",
    "call:resolve_location:search",
    "say:dropoff",
    "call:prepare_booking",
    "call:present_confirmation",
    "say",
    "call:respond_to_confirmation:reject",
  ]);
  // The first select was malformed, and named the stop of the one after it.
  assert.deepEqual(
    [8, 10, 11].map((i) => [consent.steps[i].field, consent.steps[i].state]),
    [
      ["dropoff", undefined],
      ["dropoff", "operationally_validated"],
      ["pickup", "operationally_validated"],
    ],
  );
  assert(consent.steps[8].keys.includes("task_ref"));
  // The model answered this long after the caller began to speak.
  assert.deepEqual(
    [consent.steps[15], refusal.steps[9]].map(({ after, wait }) => [
      after,
      wait,
    ]),
    [
      ["answer", 2044],
      ["answer", 2331],
    ],
  );
  assert.deepEqual(consent.judgments[0], {
    heard: [{ wait: 916, chars: 14, finished: true }],
    call: { wait: 1135, decision: "confirm" },
  });
  assert.equal(consent.judgments.length, 3);
  // The refusal was taken before its judgment came to any result.
  assert.deepEqual(refusal.judgments, [{ heard: [], call: null }]);
  // Run 27 hung up on a question the model was still asking.
  const [cut, interrupted] = scriptsFrom(receiptOf(51474844704));
  assert.deepEqual(cut.steps.at(-1), {
    kind: "say",
    after: "tool",
    unfinished: true,
    packets: 17,
  });
  assert.deepEqual(
    [interrupted.steps[4].question, interrupted.steps[4].packets],
    ["pardon", 34],
  );
  for (const kind of ["words", "tag", "language"])
    assert.equal([...heardText(kind, 14)].length, 14);
  assert.throws(() => heardText("guess", 14), /unknown_transcript/);
  const broken = receiptOf(51586795933);
  broken.calls[0].diagnostics.tool_calls.pop();
  assert.throws(() => scriptsFrom(broken), /receipt_incomplete/);
  assert.throws(
    () => scriptsFrom({ calls: broken.calls.slice(1) }),
    /receipt_incomplete/,
  );
});

test("one judgment socket is allowed for each answer and no more", () => {
  assert.equal(maxConnections, 2 + maxRepeatedAnswers + maxReadbackCorrections);
  const messages = [];
  class Socket extends EventTarget {}
  const Observed = observeVertex(Socket, {
    endpoint,
    contracts,
    publish: (msg) => messages.push(msg),
    stop: () => messages.push("stop"),
  });
  for (let i = 0; i < maxConnections; i++) new Observed(endpoint);
  assert(!messages.includes("stop"));
  new Observed(endpoint);
  assert.equal(messages.filter((msg) => msg === "stop").length, 1);
});

// The worker opens one connection for a spoken consent while the recording
// notice waits for its key. It comes before the conversation and must not take
// the dialogue's place, a judgment's place or a summary's first frame.
test("the consent connection is counted, priced and stopped apart from the conversation", async (t) => {
  const nativeRoute = {
    createRecordingConsentConfirmationSlot:
      routes.createRecordingConsentConfirmationSlot,
  };
  const consent = trackConsent(nativeRoute);
  assert.throws(() => trackConsent({}), /consent_unobservable/);
  const readback = observeRoute(() => 1, consent);
  t.after(readback.restore);
  const messages = [];
  const wrap = (Socket) =>
    observeVertex(Socket, {
      endpoint,
      contracts,
      readback,
      consent,
      publish: (msg) => messages.push(JSON.parse(JSON.stringify(msg))),
      stop: () => messages.push({ stop: true }),
    });
  const usageMetadata = { promptTokenCount: 100, totalTokenCount: 120 };
  const sample = usageSample(usageMetadata);
  const ask = (newSession) => {
    const key = new AbortController();
    const slot = nativeRoute.createRecordingConsentConfirmationSlot(
      newSession,
      {
        sessionId: "unit",
        noticeSourceEventId: "event",
        noticeAudio: Buffer.alloc(1600, 0x10),
      },
      key.signal,
    );
    return { key, slot };
  };
  let listening;
  let open;
  const { normal, confirmation } = localVertex(t, wrap, {
    beforeDialogue({ sockets, newSession }) {
      open = newSession;
      listening = ask(newSession);
      const [socket] = sockets;
      socket.open();
      socket.frame({ usageMetadata });
      // The caller's key ends it before the conversation begins.
      listening.key.abort();
      assert.equal(socket.readyState, 3);
    },
  });
  assert.equal(await listening.slot.result, undefined);
  assert.equal(readback.stats.starts, 0);
  normal.frame({ usageMetadata });
  const judgment = await confirmation();
  judgment.frame({ usageMetadata });
  await drain();
  const live = { completed: 0 };
  const report = { diagnostics: {}, usage: [], connections: 0, geo_micros: 0 };
  const trace = [];
  const receive = workerMessages({
    live,
    report,
    trace,
    judged: [],
    abort: new AbortController(),
    collector: { observe() {} },
  });
  messages.forEach(receive);
  assert.deepEqual(report.consent, { connections: 1, usage: [sample] });
  assert.equal(report.connections, 2);
  assert.equal(live.ready, true);
  assert.deepEqual(connectionCounts(trace), { dialogue: 1, confirmation: 1 });
  assert.equal(callCost(report).cost_micros, 3 * sample.micros);
  assert(!report.budget_stop);
  // A second one was never planned for.
  const again = ask(open);
  t.after(() => again.key.abort());
  assert.equal(messages.at(-2).stop, true);
  messages.forEach(receive);
  assert.equal(report.budget_stop, true);
  assert.throws(() => callCost(report), /budget_unverified/);
});

test("spending on the consent connection stops the call like any other", async () => {
  for (const frame of [
    "unreadable",
    { usageMetadata: { totalTokenCount: 5 } },
    {
      usageMetadata: {
        promptTokenCount: 0,
        totalTokenCount: Math.ceil(stopMicros / 12),
      },
    },
  ]) {
    const messages = [];
    class Socket extends EventTarget {}
    const Observed = observeVertex(Socket, {
      endpoint,
      contracts,
      consent: () => true,
      publish: (msg) => messages.push(msg),
      stop: () => messages.push("stop"),
    });
    const data = typeof frame === "string" ? frame : JSON.stringify(frame);
    new Observed(endpoint).dispatchEvent(new MessageEvent("message", { data }));
    await drain();
    assert.equal(messages.at(-1), "stop");
  }
});

// The caller alone, with every event of the system given by the test. The
// same phase runs against the production route in answer-probe.mjs.
function scriptedCall(scenario, onAnswer, onRequest) {
  const loud = Buffer.alloc(160, 0x10);
  const quiet = Buffer.alloc(160, 0xff);
  const frames = [];
  const rx = {
    get count() {
      return frames.length;
    },
    since: (index) => Buffer.concat(frames.slice(index)),
  };
  const playback = { drained: true };
  const queue = [];
  const push = queue.push.bind(queue);
  const said = [];
  const clips = {
    get(name) {
      said.push(name);
      return [quiet, loud];
    },
  };
  // The system reacts once the whole clip has been sent.
  queue.push = (...packets) => {
    push(...packets);
    setImmediate(() => {
      queue.length = 0;
      if (said.length === 1 && onRequest) onRequest(system);
      else if (said.length === 1) summary("first", 1);
      else onAnswer(said.length - 1, system);
    });
  };
  const live = {
    ready: true,
    completed: 0,
    channel: "channel",
    connection: "connection",
    mediaSession: "session",
    readback: Buffer.concat([loud, loud]),
  };
  const report = { scenario, api: [], turns: [], diagnostics: {} };
  let markers = 0;
  let ids = 0;
  const base = {
    ...pending.session,
    voice_session_id: "session",
    confirmation_state: "absent",
    active_confirmation_id: null,
    session_version: 1,
    handoff_queued: false,
    proposal_ref: "proposal",
    proposal_current: true,
    order_id: null,
  };
  const slots = new Map();
  const follow = followPrompts(live);
  function summary(id, sequence, { audio = true, marker = true } = {}) {
    if (audio) frames.push(loud, loud);
    if (marker) markers++;
    base.active_confirmation_id = id;
    base.confirmation_state = "awaiting_answer";
    slots.set(id, {
      confirmation_id: id,
      state: "awaiting_answer",
      armed_after_playback_seq: String(sequence),
      playback_generation: 1,
      readback_playback_id: "playback-" + id,
    });
    live.armed = {
      session: "session",
      confirmation: id,
      sequence,
      generation: 1,
    };
  }
  const system = {
    summary,
    live,
    base,
    report,
    prompt: (kind) => follow({ prompt: { id: ++ids, kind, ms: ids } }),
    // What the caller hears after a prompt, up to the end of the turn.
    speak({ audio = loud, complete = true } = {}) {
      follow({ question: ids });
      frames.push(audio);
      if (complete) follow({ question: ids, complete: true });
    },
    settle(decision) {
      const slot = slots.get(base.active_confirmation_id);
      live.decision = {
        role: "confirmation",
        callHash: "hash",
        sourceUtteranceRefs: ["utterance"],
      };
      report.api.push({
        tool_name: "respond_to_confirmation",
        session_sha256: db.publicState(base).session_sha256,
        call_id_sha256: "hash",
        outcome: "ok",
      });
      slot.decision = decision;
      slot.state = decision === "confirm" ? "consumed" : "invalidated";
      base.confirmation_state = slot.state;
      base.active_confirmation_id = null;
      base.receipt_status = "succeeded";
      // Dispatch waits for the recording, which ends with the call.
      base.work_status = "pending";
      if (decision === "confirm") base.order_id = "order";
    },
  };
  const result = converse({
    run: {},
    fixture: {},
    clips,
    bridge: {
      ariServer: {
        core: {
          getMediaAudioSummary: () => ({ buffering_markers_count: markers }),
        },
      },
    },
    live,
    report,
    rx,
    playback,
    queue,
    signal: AbortSignal.timeout(30_000),
    store: {
      publicState: db.publicState,
      readSlot: async (_run, _fixture, _channel, presented) => ({
        ...base,
        confirmation_id: null,
        ...slots.get(presented ?? base.active_confirmation_id),
      }),
      capturePresentation: async (_run, s, armed) => ({
        playbackId: s.readback_playback_id,
        playbackGeneration: armed.generation,
        playbackSequence: armed.sequence,
        armedAtInputEpoch: 0,
        proposal: { proposalRef: s.proposal_ref },
      }),
    },
  });
  return { result, report, live, said };
}

test("the caller answers once, repeats the same words only after a heard re-ask, and stops at a handoff", async () => {
  const outcome = async (scenario, onAnswer) => {
    const { result, report, live, said } = scriptedCall(scenario, onAnswer);
    const error = await result.then(
      () => null,
      (reason) => reason.message,
    );
    const { given, repeated, reasks, last_prompts, handoffs } =
      answerSummary(live);
    return {
      error,
      said: said.slice(1),
      stall: report.stall_code,
      counts: [given, repeated, reasks, last_prompts, handoffs],
      report,
      booking: live.booking,
    };
  };
  const reask = (system) => {
    system.prompt("reask");
    system.speak();
  };
  const first = await outcome("B01", (n, system) => system.settle("confirm"));
  assert.deepEqual(first.said, ["confirm"]);
  assert.deepEqual(first.counts, [1, 0, 0, 0, 0]);
  assert.equal(first.error, null);
  // Read back after the hangup, with what the caller had heard and answered.
  assert.equal(first.report.booking, undefined);
  assert.equal(first.booking.presented, "first");
  assert.deepEqual(first.booking.presentation, {
    playbackId: "playback-first",
    playbackGeneration: 1,
    playbackSequence: 1,
    armedAtInputEpoch: 0,
    proposal: { proposalRef: "proposal" },
    principalId: undefined,
    sourceUtteranceRefs: ["utterance"],
  });

  const second = await outcome("B01", (n, system) =>
    n === 1 ? reask(system) : system.settle("confirm"),
  );
  assert.deepEqual(second.said, ["confirm", "confirm"]);
  assert.deepEqual(second.counts, [2, 1, 1, 0, 0]);
  assert.equal(second.error, null);
  assert.equal(
    second.report.playback.received_frames,
    second.report.turns.at(-1).after_rx_packets,
  );

  const exhausted = await outcome("B01", (n, system) => {
    if (n <= 2) return reask(system);
    system.prompt("last_prompt");
    system.speak();
    setTimeout(() => {
      system.base.handoff_queued = true;
      system.prompt("handoff");
    }, 400);
  });
  assert.deepEqual(exhausted.said, ["confirm", "confirm", "confirm"]);
  assert.deepEqual(exhausted.counts, [3, 2, 2, 1, 1]);
  assert.equal(exhausted.error, "handoff");
  assert.equal(exhausted.stall, "handoff_wait");
  assert.equal(exhausted.booking, undefined);

  const refused = await outcome("B01-reject", (n, system) =>
    n === 1 ? reask(system) : system.settle("reject"),
  );
  assert.deepEqual(refused.said, ["reject", "reject"]);
  assert.deepEqual(refused.counts, [2, 1, 1, 0, 0]);
  assert.equal(refused.error, null);
  assert.equal(refused.report.rejection, true);

  const replayed = await outcome("B01", (n, system) => {
    if (n > 1) return system.settle("confirm");
    system.prompt("reask");
    system.summary("second", 2);
  });
  assert.deepEqual(replayed.said, ["confirm", "confirm"]);
  assert.equal(replayed.error, null);
  assert.deepEqual(
    replayed.report.playback.confirmation_sha256 ===
      first.report.playback.confirmation_sha256,
    false,
  );
});

test("the caller stops as soon as the system asks for a human before any summary was answered", async () => {
  for (const act of [
    (system) => (system.base.handoff_queued = true),
    (system) => system.prompt("readback_handoff"),
    (system) => system.prompt("call_handoff_unavailable"),
    // Announced by the worker's own voice, so the model gets no prompt.
    (system) =>
      (system.report.diagnostics.handoff_requests = [{ by: "provider_lost" }]),
  ]) {
    const { result, report, said } = scriptedCall("B01", () => {}, act);
    await assert.rejects(result, { message: "handoff" });
    assert.equal(report.stall_code, "handoff_wait");
    assert.deepEqual(said, ["request"]);
  }
  // A silent-call prompt alone is no reason to give up.
  const { result } = scriptedCall(
    "B01",
    (_, system) => system.settle("confirm"),
    (system) => {
      system.prompt("silence");
      system.summary("first", 1);
    },
  );
  await result;
});

test("the caller stays silent without a heard re-ask of the open summary, and a stuck call fails", async (t) => {
  const cases = {
    "nothing happens": () => {},
    "prompt without speech": (system) => system.prompt("reask"),
    "unfinished question": (system) => {
      system.prompt("reask");
      system.speak({ complete: false });
    },
    "inaudible question": (system) => {
      system.prompt("reask");
      system.speak({ audio: Buffer.alloc(160, 0xff) });
    },
    "offer of a human agent": (system) => {
      system.prompt("last_prompt");
      system.speak();
    },
    "expired proposal": (system) => {
      system.base.proposal_current = false;
      system.prompt("reask");
      system.speak();
    },
    "summary not heard": (system) =>
      system.summary("second", 2, { audio: false }),
    "summary without its own marker": (system) =>
      system.summary("second", 2, { marker: false }),
  };
  let ahead = 0;
  const clock = performance.now.bind(performance);
  t.mock.method(performance, "now", () => clock() + ahead);
  async function stuck([name, act], answers = 1) {
    const { result, report, said } = scriptedCall("B01", (n, system) => {
      act(system, n);
      if (n === answers) setTimeout(() => (ahead += answerWaitMs + 5_000), 700);
    });
    await assert.rejects(result, { name: "TimeoutError" }, name);
    const expected = ["request", ...Array(answers).fill("confirm")];
    assert.deepEqual(said, expected, name);
    assert.equal(report.stall_code, "answer_unsettled", name);
  }
  await Promise.all(Object.entries(cases).map((entry) => stuck(entry)));
  // One request gets one answer, even when nothing follows it. On its own,
  // because the cases above move the shared clock.
  const once = (system, n) => {
    if (n > 1) return;
    system.prompt("reask");
    system.speak();
  };
  await stuck(["request already answered", once], 2);
});

// Run 27, B01: the model searched the drop-off in a turn of its own, and its
// next turn had played for 0.34 s when playback ran dry. The caller took that
// for the end of the question, recognized nothing and gave up.
test("the caller waits for the end of the model's turn, not for a gap in playback or a turn with only a tool call", async (t) => {
  const trace = diagnostics();
  const { normal } = localVertex(t, trace.wrap);
  const frames = [];
  const loud = Buffer.alloc(160, 0x10);
  const rx = {
    get count() {
      return frames.length;
    },
    since: (index) => Buffer.concat(frames.slice(index)),
  };
  const playback = { drained: true };
  const abort = new AbortController();
  const live = {
    channel: "channel",
    connection: "connection",
    mediaSession: "session",
    completed: 0,
  };
  const report = {
    scenario: "B01",
    api: [],
    turns: [],
    usage: [],
    connections: 0,
    diagnostics: {},
  };
  const receive = workerMessages({
    live,
    report,
    trace: [],
    judged: [],
    abort,
    collector: { observe() {} },
  });
  let read = 0;
  const deliver = async () => {
    await drain();
    for (; read < trace.messages.length; read++) receive(trace.messages[read]);
  };
  const hear = (packets) => frames.push(...Array(packets).fill(loud));
  const pause = () => new Promise((resolve) => setTimeout(resolve, 400));
  const boundary = { serverContent: { turnComplete: true } };
  await deliver();
  const said = [];
  // The packets each recognizer got, one entry for each time it was fed.
  const heard = [];
  const queue = [];
  const push = queue.push.bind(queue);
  queue.push = (...packets) => {
    push(...packets);
    setImmediate(async () => {
      queue.length = 0;
      if (said.length === 1) {
        normal.frame(audioFrame());
        hear(104);
        normal.frame(boundary);
        return deliver();
      }
      if (said.length > 2) return abort.abort();
      normal.calls(locationCall("search", complete));
      normal.frame(boundary);
      await deliver();
      assert.equal(live.completed, 2);
      await pause();
      normal.frame(audioFrame());
      await deliver();
      hear(17);
      // It is recognized while the rest of the sentence is still to come.
      while (heard.length < 3) await pause();
      hear(200);
      normal.frame(audioFrame());
      normal.frame(boundary);
      await deliver();
    });
  };
  await assert.rejects(
    converse({
      run: {},
      fixture: {},
      bridge: { ariServer: { core: { getMediaAudioSummary: () => null } } },
      clips: {
        get(name) {
          said.push(name);
          return [loud];
        },
      },
      live,
      report,
      rx,
      playback,
      queue,
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(20_000)]),
      store: {
        publicState: db.publicState,
        readSlot: async () => ({
          ...pending.session,
          voice_session_id: "session",
          confirmation_state: "absent",
          active_confirmation_id: null,
          session_version: 1,
        }),
      },
      listen() {
        const fed = [];
        const turn = heard.push(fed);
        return {
          write: (bytes) => fed.push(bytes.length / 160),
          async finish() {
            // The model goes on while its question is being recognized.
            if (turn === 1) hear(50);
            return ["請問目的地", "請問上車地點", "請問目的地"][turn - 1];
          },
          stop() {},
        };
      },
    }),
    { name: "AbortError" },
  );
  assert.deepEqual(heard, [[104], [154], [17, 200]]);
  assert.deepEqual(said, ["request", "pickup", "dropoff"]);
  assert.equal(report.stall_code, undefined);
});

test("the driver's phone signs in once and keeps the position fresh for as long as a call may last", async (t) => {
  // The product's own rule, at the time run 28's pace reaches a booking.
  const state = (ageMs) =>
    eligibility.RuntimeEligibilityEvaluator.prototype.classifyLocationState({
      evaluatedAt: new Date(ageMs).toISOString(),
      currentLocation: {
        accuracyM: 5,
        recordedAt: new Date(0).toISOString(),
      },
    });
  assert.equal(state(94_190), "stale");
  assert.equal(state(2 * heartbeatMs + 5000), "fresh");

  const fixture = {
    driverId: "driver-" + privateMarker,
    vehicleId: "vehicle-" + privateMarker,
    pickup: { lat: 24.92, lng: 121.23 },
  };
  const requests = [];
  let answer;
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const part of request) body += part;
    const { url, headers } = request;
    requests.push({ url, token: headers.authorization, ...JSON.parse(body) });
    const { status = 200, data } = answer(requests.at(-1));
    response.writeHead(status, { "content-type": "application/json" });
    // The API's own conversion of every response body.
    response.end(JSON.stringify(wire.deepToSnakeCase({ data })));
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const session = { data: { accessToken: privateMarker } };
  const start = (report, reply, login = session) => {
    requests.length = 0;
    answer = (request) =>
      request.items ? reply(request.items[0], requests.length - 1) : login;
    return startDriverApp({
      api: "http://127.0.0.1:" + server.address().port,
      fixture,
      activationToken: "once",
      report,
      everyMs: 5,
    });
  };
  const taken = ({ eventId }) => ({
    data: { items: [{ eventId, currentLocationUpdated: true }] },
  });

  const report = {};
  const phone = await start(report, (item, beat) =>
    beat === 2 ? { status: 503 } : taken(item),
  );
  // The position is current before the call starts, not one interval later.
  assert.deepEqual(report.driver_app, {
    signed_in: true,
    accepted: 1,
    refused: 0,
  });
  // One failed report does not end the later ones.
  await until(AbortSignal.timeout(5000), () => report.driver_app.accepted > 2);
  await phone.stop();
  const sent = requests.length;
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(requests.length, sent);
  const { accepted, refused } = report.driver_app;
  assert.deepEqual([accepted + refused, refused], [sent - 1, 1]);
  assert.ok(!JSON.stringify(report).includes(privateMarker));

  const [login, ...beats] = requests;
  assert.equal(login.url, "/api/auth/driver/device/register");
  assert.equal(login.activationToken, "once");
  assert.equal(login.token, undefined);
  assert.deepEqual(
    beats.map(({ items: [{ sequenceNo }] }) => sequenceNo),
    beats.map((_, i) => i + 1),
  );
  for (const { url, token, items } of beats) {
    assert.equal(url, "/api/driver/location-heartbeats/batch");
    assert.equal(token, "Bearer " + privateMarker);
    const [{ driverId, vehicleId, deviceId, lat, lng, workState }] = items;
    assert.equal(deviceId, login.deviceId);
    assert.deepEqual({ driverId, vehicleId, pickup: { lat, lng } }, fixture);
    assert.equal(workState, "available");
  }

  // A phone that cannot report stops the call before anything is paid for.
  const old = ({ eventId }) => ({
    data: { items: [{ eventId, currentLocationUpdated: false }] },
  });
  const other = () => taken({ eventId: "other" });
  for (const reply of [
    () => ({ status: 403 }),
    old,
    other,
    () => ({ data: {} }),
  ]) {
    const failed = {};
    await assert.rejects(start(failed, reply), {
      message: "driver_app_refused",
    });
    assert.deepEqual(failed.driver_app, {
      signed_in: true,
      accepted: 0,
      refused: 1,
    });
  }
  for (const login of [{ status: 403 }, { data: {} }]) {
    const unknown = {};
    await assert.rejects(start(unknown, taken, login), {
      message: "driver_app_refused",
    });
    assert.equal(unknown.driver_app.signed_in, false);
    assert.equal(requests.length, 1);
  }
});

test("a failed job leaves its fixed code in the receipt, never other error text", () => {
  for (const [error, code] of [
    [null, null],
    ["unexpected_api_egress", "unexpected_api_egress"],
    [
      "voice_recording_worker_unavailable:503",
      "voice_recording_worker_unavailable:503",
    ],
    [
      "voice_recording_manifest_unverified: " + privateMarker,
      "voice_recording_manifest_unverified",
    ],
    ["Api Request Error", "other"],
    ["+886912345678", "other"],
    ["order_0912345678 is unknown", "other"],
    ["connect ECONNREFUSED 127.0.0.1:13002", "other"],
  ])
    assert.equal(db.failureCode(error), code);
});

test("a recognizer gets the audio as it arrives and reports only a result of its own", async (t) => {
  const folder = mkdtempSync(join(tmpdir(), "listen-"));
  t.after(() => rmSync(folder, { recursive: true }));
  const command = (name, script) => {
    const file = join(folder, name);
    writeFileSync(file, "#!/bin/sh\n" + script, { mode: 0o700 });
    return file;
  };
  const signal = AbortSignal.timeout(10_000);
  const started = join(folder, "started");
  const count = command(
    "count",
    `head -c 320 >/dev/null; : >"${started}"; wc -c`,
  );
  const ear = startListening(signal, count);
  ear.write(Buffer.alloc(160));
  await until(signal, () => existsSync(started));
  ear.write(Buffer.alloc(320));
  assert.equal(await ear.finish(), "640");
  const failed = startListening(signal, command("fail", "exit 3"));
  failed.write(Buffer.alloc(160));
  await assert.rejects(failed.finish(), { message: "recognition" });
  await assert.rejects(startListening(signal, folder + "/none").finish(), {
    message: "recognition",
  });
  // The call or the turn ended, or the caller no longer needs the result.
  const waits = command("wait", "exec sleep 60");
  const turn = new AbortController();
  const cut = startListening(turn.signal, waits).finish();
  turn.abort();
  await assert.rejects(cut, { message: "recognition" });
  const unused = startListening(signal, waits);
  unused.stop();
  await assert.rejects(unused.finish(), { message: "recognition" });
});

test("the model holds the floor from its first frame until a turn leaves no tool result unanswered", async (t) => {
  const trace = diagnostics();
  const { normal, confirmation } = localVertex(t, trace.wrap);
  const live = { completed: 0 };
  const receive = workerMessages({
    live,
    report: { diagnostics: {}, usage: [], connections: 0 },
    trace: [],
    judged: [],
    abort: new AbortController(),
    collector: { observe() {} },
  });
  let read = 0;
  const busy = async (value) => {
    normal.frame(value);
    await drain();
    for (; read < trace.messages.length; read++) receive(trace.messages[read]);
    return live.busy;
  };
  const boundary = { serverContent: { turnComplete: true } };
  const call = {
    toolCall: { functionCalls: [locationCall("a", complete)] },
  };
  assert.equal(await busy(audioFrame()), true);
  assert.equal(await busy(boundary), false);
  // Speech, then a call: what it found is still to be said.
  assert.equal(await busy(audioFrame()), true);
  assert.equal(await busy(call), true);
  assert.equal(await busy(boundary), true);
  // A second call in the next turn, then the result in the same turn.
  assert.equal(await busy(call), true);
  assert.equal(await busy(boundary), true);
  assert.equal(await busy(call), true);
  assert.equal(await busy(audioFrame()), true);
  assert.equal(await busy(boundary), false);
  // The caller spoke over it, or it had nothing to say after all.
  assert.equal(await busy(call), true);
  assert.equal(await busy({ serverContent: { interrupted: true } }), true);
  assert.equal(await busy(boundary), false);
  assert.equal(await busy(call), true);
  assert.equal(await busy(boundary), true);
  assert.equal(await busy(boundary), false);
  // A judgment on its own socket never takes the floor.
  const child = await confirmation();
  child.frame(audioFrame());
  await drain();
  for (; read < trace.messages.length; read++) receive(trace.messages[read]);
  assert.equal(live.busy, false);
  assert.equal(live.completed, 7);
});

// Run 27, B01-reject: not one packet of the summary was sent, and nothing in
// the receipt said why.
test("each summary synthesis leaves its lengths and a fixed result, and one over 30 s is refused by the worker's own adapter", async (t) => {
  const renders = [];
  let ms = 0;
  const wav = (seconds) =>
    encodeWavPcm16(new Uint8Array(Math.round(seconds * 16_000)).fill(1));
  const lengths = { short: 24.387, long: 33.164, notice: 3 };
  const played = [];
  const tts = await readbackSpeech(
    (bytes, isSummary) => {
      if (!output.wavToMuLawCarrierFrames(bytes)?.length) throw Error();
      played.push(isSummary);
    },
    {
      renders,
      now: () => ++ms,
      summary: () => "short",
      render: async (text) => {
        if (!lengths[text]) throw Error(privateMarker);
        return wav(lengths[text]);
      },
    },
  );
  t.after(() => tts.close());
  const { adapter } = composition.composeConfirmationTtsProvider({
    env: {
      VOICE_NATIVE_HOSTED_TRANSPORT_ENABLED: "true",
      VOICE_CONFIRMATION_TTS_PROVIDER: "google_cloud_tts",
      VOICE_CONFIRMATION_TTS_URL: tts.endpoint,
      VOICE_CONFIRMATION_TTS_ACCESS_TOKEN: "unit",
      VOICE_NATIVE_GEMINI_PROJECT: profile.project,
    },
  });
  const speak = (text) => adapter.synthesizeWav({ sessionId: "unit", text });
  assert.equal((await speak("short")).length, 44 + 24_387 * 16);
  await assert.rejects(speak("long"));
  await assert.rejects(speak(privateMarker));
  await assert.rejects(speak("字".repeat(501)));
  // The worker's own sentence is not the summary the caller waits for.
  await speak("notice");
  assert.deepEqual(played, [true, false]);
  const row = (at_ms, chars, audio_ms, result, summary = false) => ({
    at_ms,
    done_ms: at_ms + 1,
    chars,
    audio_ms,
    summary,
    result,
  });
  assert.deepEqual(renders, [
    row(1, 5, 24387, "ok", true),
    row(3, 4, 33164, "format"),
    row(5, privateMarker.length, null, "synthesis"),
    row(7, 501, null, "text_limit"),
    row(9, 6, 3000, "ok"),
  ]);
  assert.equal(formatSafeStructuredLog(renders), JSON.stringify(renders));
  // The same audio is also what the worker's adapter itself refuses.
  assert.throws(() => composition.normalizeWavToAsterisk8k(wav(33.164)), {
    code: "VOICE_CONFIRMATION_TTS_AUDIO_TOO_LONG",
  });
  assert.equal(composition.normalizeWavToAsterisk8k(wav(30)).length, 480_044);
});

// ---- DEV-5 offline expansion tests ----

test("DEV-5 starts an independent US$5 ledger from 0 at run 35 while leaving DEV-4's US$4.690760 archive untouched", () => {
  assert.equal(DEV4_ARCHIVED_LAST_RUN, 34);
  assert.equal(DEV4_ARCHIVED_SPEND_MICROS, 4_690_760);
  assert.equal(DEV4_FINAL_SPEND_MICROS, 4_690_760);
  const archivedSum = dev4ArchivedRuns.reduce(
    (sum, r) => sum + (r.micros ?? 0),
    0,
  );
  assert.equal(archivedSum, 4_690_760);

  const archiveEntries = dev4ArchivedRuns.map((pin) => ({
    number: pin.number,
    databaseId: pin.id,
    headSha: pin.sha,
    headBranch: `${pin.owner}/voice-e2e-live-provider-001-dev-4`,
    conclusion: pin.conclusion,
    attempt: 1,
    status: "completed",
    event: "pull_request",
  }));

  const env35 = {
    GITHUB_RUN_NUMBER: "35",
    GITHUB_RUN_ATTEMPT: "1",
    GITHUB_HEAD_REF: "gemini2/voice-e2e-live-provider-001-dev-5",
  };
  const testRun35Auth = {
    dev5Auth: { number: 35, branch: env35.GITHUB_HEAD_REF, micros: 0 },
  };
  assert.equal(
    priorSpend(
      env35,
      archiveEntries,
      () => null,
      () => null,
      testRun35Auth,
    ),
    0,
  );
  // Altered DEV-4 archive entry fails closed.
  const tamperedArchive = archiveEntries.map((r) =>
    r.number === 33 ? { ...r, databaseId: 999 } : r,
  );
  assert.throws(
    () =>
      priorSpend(
        env35,
        tamperedArchive,
        () => null,
        () => null,
        testRun35Auth,
      ),
    /budget_history_invalid/,
  );
  // Run number <= 34 fails closed for DEV-5 before iterating history.
  assert.throws(
    () =>
      priorSpend(
        { ...env35, GITHUB_RUN_NUMBER: "34" },
        archiveEntries.slice(0, 33),
        () => null,
        () => null,
      ),
    /budget_run_unauthorized/,
  );

  // Run 35 billed (prefix of 2 calls: B02, B03) carries into run 36.
  const run35 = {
    number: 35,
    databaseId: 60000000001,
    headSha: "1".repeat(40),
    headBranch: "gemini/voice-e2e-live-provider-001-dev-5",
    conclusion: "failure",
    attempt: 1,
    status: "completed",
    event: "pull_request",
  };
  const receipt35 = {
    sim_channel: "full_booking",
    mode: "full_booking",
    run_id: String(run35.databaseId),
    candidate_sha: run35.headSha,
    stage: "finished",
    passed: false,
    calls: ["B02", "B03"].map((scenario, idx) => ({
      ...profile,
      scenario,
      candidate_sha: run35.headSha,
      geo_micros: idx === 0 ? 10 : 0,
      connections: idx === 0 ? 1 : 0,
      usage:
        idx === 0
          ? [
              {
                socket: 1,
                ...usageSample({ promptTokenCount: 100, totalTokenCount: 120 }),
              },
            ]
          : [],
    })),
  };
  assert.deepEqual(dev5Authorized, {
    number: null,
    branch: "gemini2/voice-e2e-live-provider-001-dev-5",
    micros: 3_468_359,
  });
  assert.deepEqual(dev5PinnedRun60, {
    number: 60,
    id: 53073741510,
    sha: "bc01d0cb28661f1c406fbbc57c5aac9aadf2bdb7",
    branch: "gemini2/voice-e2e-live-provider-001-dev-5",
    conclusion: "failure",
    prior_micros: 2_980_813,
    micros: 487_546,
    cumulative_micros: 3_468_359,
    receipt: "e635d6c9399f41bddb959647a0fbb77d625165e4dde3a3267fdafe1738dc18aa",
    passed: false,
    calls_complete: true,
    expected_calls: 3,
  });
  const run60ReceiptBytes = gunzipSync(
    readFileSync(
      new URL(`./receipts/${dev5PinnedRun60.id}.json.gz`, import.meta.url),
    ),
  );
  assert.equal(
    createHash("sha256").update(run60ReceiptBytes).digest("hex"),
    dev5PinnedRun60.receipt,
  );
  assert.equal(dev5PinnedTimeoutRun35.micros, 800_000);
  assert.deepEqual(dev5PinnedRun38, {
    number: 38,
    id: 52623659999,
    sha: "be5cc7f69e25937a37ebaffe694777a7b1ed561f",
    branch: "gemini2/voice-e2e-live-provider-001-dev-5",
    conclusion: "failure",
    prior_micros: 1_184_427,
    micros: 200_000,
    receipt: "714487d5a87521ccd608e42b30b6f42f6e2a68d8b689bbb2c4173b2070af4998",
    unmetered_upper_bound: true,
    evidence_readme_sha256:
      "8cc48d79e5ab5e06f4bddab5968991867fdc3308de2b75aa168f0c0f09261137",
  });
  assert.deepEqual(dev5PinnedRun39, {
    number: 39,
    id: 52695720666,
    sha: "bfc5fa45a53df4ae28426af171048aef9e2f665b",
    branch: "gemini2/voice-e2e-live-provider-001-dev-5",
    conclusion: "failure",
    prior_micros: 1_384_427,
    micros: 396_101,
    receipt: "4037e77343a66589cd3307cdf7df23c6a094348d53c5a735670fad30aed10502",
  });
  assert.deepEqual(dev5PinnedRun40, {
    number: 40,
    id: 52702183794,
    sha: "1f9ed9683260d43b1427f77b9136d0fe763cc881",
    branch: "gemini2/voice-e2e-live-provider-001-dev-5",
    conclusion: "failure",
    prior_micros: 1_780_528,
    micros: 750_000,
    receipt: "bd3488880f4780276bd38cd8d836c709b459991c1fe10879e8120eb1ac9a161d",
    unmetered_upper_bound: true,
    expected_stall_code: null,
    evidence_readme_sha256:
      "36a2be46f150c62774f3c7caefa45b4811cf07295d9913f6a546baa2f600ffa3",
  });
  const env36 = { ...env35, GITHUB_RUN_NUMBER: "36" };
  const env37 = { ...env35, GITHUB_RUN_NUMBER: "37" };
  const env38 = { ...env35, GITHUB_RUN_NUMBER: "38" };
  const env39 = { ...env35, GITHUB_RUN_NUMBER: "39" };
  const env40 = { ...env35, GITHUB_RUN_NUMBER: "40" };
  const env41 = { ...env35, GITHUB_RUN_NUMBER: "41" };
  const env42 = { ...env35, GITHUB_RUN_NUMBER: "42" };
  const pinnedRun35 = {
    number: 35,
    databaseId: 52011724037,
    headSha: "08548de79170a8edf57bc07c0cb5b5e6901b3817",
    headBranch: "gemini/voice-e2e-live-provider-001-dev-5",
    conclusion: "failure",
    attempt: 1,
    status: "completed",
    event: "pull_request",
  };
  const pinnedRun36 = {
    number: 36,
    databaseId: dev5PinnedRun36.id,
    headSha: dev5PinnedRun36.sha,
    headBranch: dev5PinnedRun36.branch,
    conclusion: dev5PinnedRun36.conclusion,
    attempt: 1,
    status: "completed",
    event: "pull_request",
  };
  const pinnedRun37 = {
    number: 37,
    databaseId: dev5PinnedRun37.id,
    headSha: dev5PinnedRun37.sha,
    headBranch: dev5PinnedRun37.branch,
    conclusion: dev5PinnedRun37.conclusion,
    attempt: 1,
    status: "completed",
    event: "pull_request",
  };
  const pinnedRun38 = {
    number: 38,
    databaseId: dev5PinnedRun38.id,
    headSha: dev5PinnedRun38.sha,
    headBranch: dev5PinnedRun38.branch,
    conclusion: dev5PinnedRun38.conclusion,
    attempt: 1,
    status: "completed",
    event: "pull_request",
  };
  const pinnedRun39 = {
    number: 39,
    databaseId: dev5PinnedRun39.id,
    headSha: dev5PinnedRun39.sha,
    headBranch: dev5PinnedRun39.branch,
    conclusion: dev5PinnedRun39.conclusion,
    attempt: 1,
    status: "completed",
    event: "pull_request",
  };
  const pinnedRun40 = {
    number: 40,
    databaseId: dev5PinnedRun40.id,
    headSha: dev5PinnedRun40.sha,
    headBranch: dev5PinnedRun40.branch,
    conclusion: dev5PinnedRun40.conclusion,
    attempt: 1,
    status: "completed",
    event: "pull_request",
  };
  const prior38 = [
    ...archiveEntries,
    pinnedRun35,
    pinnedRun36,
    pinnedRun37,
    pinnedRun38,
  ];
  const prior39 = [...prior38, pinnedRun39];
  const prior40 = [...prior39, pinnedRun40];
  const run41Opts = (micros = 2_530_528, pins = dev5PinnedRuns) => ({
    dev5Auth: { number: 41, branch: dev5Authorized.branch, micros },
    dev5PinnedTimeoutRun: dev5PinnedTimeoutRun35,
    dev5PinnedReceiptRuns: pins,
  });
  // Run #41 accepts ONLY pinned Runs #35 (800,000), #36 (184,427), #37 (200,000),
  // #38 (200,000), #39 (396,101), and #40 (750,000 upper bound -> 2,530,528).
  assert.equal(
    priceHistory(
      env41,
      prior40,
      () => null,
      () => null,
      undefined,
      run41Opts(),
    ),
    2_530_528,
  );
  // Tampered Run #35 SHA or databaseId still fails closed.
  assert.throws(
    () =>
      priceHistory(
        env41,
        [
          ...archiveEntries,
          { ...pinnedRun35, headSha: "a".repeat(40) },
          pinnedRun36,
          pinnedRun37,
          pinnedRun38,
          pinnedRun39,
          pinnedRun40,
        ],
        () => null,
        () => null,
        undefined,
        run41Opts(),
      ),
    /budget_receipt_invalid/,
  );
  assert.throws(
    () =>
      priceHistory(
        env41,
        [
          ...archiveEntries,
          { ...pinnedRun35, databaseId: 52011724038 },
          pinnedRun36,
          pinnedRun37,
          pinnedRun38,
          pinnedRun39,
          pinnedRun40,
        ],
        () => null,
        () => null,
        undefined,
        run41Opts(),
      ),
    /budget_receipt_invalid/,
  );
  // Tampered Run #36..#40 SHA / id / branch / conclusion fails closed.
  for (const [idx, patch] of [
    [1, { headSha: "f".repeat(40) }],
    [2, { headSha: "e".repeat(40) }],
    [3, { headSha: "d".repeat(40) }],
    [4, { headSha: "c".repeat(40) }],
    [5, { headSha: "b".repeat(40) }],
    [5, { databaseId: pinnedRun40.databaseId + 1 }],
    [5, { headBranch: "gemini/voice-e2e-live-provider-001-dev-5" }],
    [5, { conclusion: "success" }],
  ]) {
    const mutated = [
      pinnedRun35,
      pinnedRun36,
      pinnedRun37,
      pinnedRun38,
      pinnedRun39,
      pinnedRun40,
    ];
    mutated[idx] = { ...mutated[idx], ...patch };
    assert.throws(
      () =>
        priceHistory(
          env41,
          [...archiveEntries, ...mutated],
          () => null,
          () => null,
          undefined,
          run41Opts(),
        ),
      /budget_history_invalid/,
    );
  }
  // Wrong cumulative / prior spend amounts fail closed.
  for (const badMicros of [1_780_528, 2_530_527, 2_530_529]) {
    assert.throws(
      () =>
        priceHistory(
          env41,
          prior40,
          () => null,
          () => null,
          undefined,
          run41Opts(badMicros),
        ),
      /budget_spend_mismatch/,
    );
  }
  assert.throws(
    () =>
      priceHistory(
        env41,
        prior40,
        () => null,
        () => null,
        undefined,
        run41Opts(2_530_528, [
          dev5PinnedRun36,
          dev5PinnedRun37,
          dev5PinnedRun38,
          dev5PinnedRun39,
          { ...dev5PinnedRun40, prior_micros: 1_780_527 },
        ]),
      ),
    /budget_spend_mismatch/,
  );
  // Duplicate Run #40 entries, duplicate databaseIds, and duplicate pins fail closed.
  assert.throws(
    () =>
      priceHistory(
        env41,
        [...prior40, pinnedRun40],
        () => null,
        () => null,
        undefined,
        run41Opts(),
      ),
    /budget_history_missing/,
  );
  assert.throws(
    () =>
      priceHistory(
        env41,
        [
          ...archiveEntries,
          pinnedRun35,
          pinnedRun36,
          pinnedRun37,
          pinnedRun38,
          pinnedRun40,
          pinnedRun40,
        ],
        () => null,
        () => null,
        undefined,
        run41Opts(),
      ),
    /budget_history_invalid/,
  );
  assert.throws(
    () =>
      priceHistory(
        env42,
        [...prior40, { ...pinnedRun40, number: 41 }],
        () => null,
        () => null,
        undefined,
        {
          dev5Auth: {
            number: 42,
            branch: dev5Authorized.branch,
            micros: 2_530_528,
          },
          dev5PinnedTimeoutRun: dev5PinnedTimeoutRun35,
          dev5PinnedReceiptRuns: dev5PinnedRuns,
        },
      ),
    /budget_history_invalid/,
  );
  assert.throws(
    () =>
      priceHistory(
        env41,
        prior40,
        () => null,
        () => null,
        undefined,
        run41Opts(2_530_528, [...dev5PinnedRuns, dev5PinnedRun40]),
      ),
    /budget_history_invalid/,
  );
  // Unexpected receipt on pinned Run #35 still goes through validateDynamicReceipt.
  assert.throws(
    () =>
      priorSpend(
        env41,
        prior40,
        (r) =>
          r.number === 35
            ? {
                ...receipt35,
                run_id: String(pinnedRun35.databaseId),
                candidate_sha: pinnedRun35.headSha,
                calls: receipt35.calls.map((c) => ({
                  ...c,
                  candidate_sha: pinnedRun35.headSha,
                })),
              }
            : null,
        () => null,
        run41Opts(),
      ),
    /budget_spend_mismatch/,
  );
  // Explicit Run #41 auth accepts Run #41 at 2,530,528 micros, while default
  // locked gate (number: null) rejects closed runs 35..42, 60 AND next runs 61/62
  // BEFORE cloud auth.
  assert.equal(
    priceHistory(
      env41,
      prior40,
      () => null,
      () => null,
      undefined,
      run41Opts(),
    ),
    2_530_528,
  );
  const env60 = { ...env35, GITHUB_RUN_NUMBER: "60" };
  const env61 = { ...env35, GITHUB_RUN_NUMBER: "61" };
  const env62 = { ...env35, GITHUB_RUN_NUMBER: "62" };
  for (const [envRun, hist] of [
    [env35, archiveEntries],
    [env36, [...archiveEntries, pinnedRun35]],
    [env37, [...archiveEntries, pinnedRun35, pinnedRun36]],
    [env38, [...archiveEntries, pinnedRun35, pinnedRun36, pinnedRun37]],
    [env39, prior38],
    [env40, prior39],
    [env41, prior40],
    [env42, prior40],
    [env60, prior40],
    [env61, prior40],
    [env62, prior40],
  ]) {
    assert.throws(
      () =>
        priorSpend(
          envRun,
          hist,
          () => null,
          () => null,
        ),
      /budget_run_unauthorized/,
    );
    assert.throws(
      () =>
        checkHistory(
          {
            ...envRun,
            GITHUB_REPOSITORY: "owner/repo",
            RUNNER_TEMP: tmpdir(),
          },
          () => assert.fail("unauthorized DEV-5 run must not invoke gh"),
        ),
      /budget_run_unauthorized/,
    );
  }
  // Simulate a synchronize merge push from origin/dev on the same branch.
  assert.equal(
    needsIsolatedCall(
      { action: "synchronize", before: "2".repeat(40) },
      {
        status: "ahead",
        files: ["tests/e2e/voice-audio/provider/full-booking/policy.mjs"],
      },
    ),
    true,
  );
  // Prior owner's branch is rejected for both Run #38 and #39 without invoking gh.
  const priorOwnerEnv38 = {
    ...env38,
    GITHUB_HEAD_REF: "gemini/voice-e2e-live-provider-001-dev-5",
  };
  assert.throws(
    () =>
      checkHistory(
        {
          ...priorOwnerEnv38,
          GITHUB_REPOSITORY: "owner/repo",
          RUNNER_TEMP: tmpdir(),
        },
        () => assert.fail("prior owner branch must not invoke gh"),
      ),
    /budget_run_unauthorized/,
  );
  assert.throws(
    () =>
      priorSpend(
        priorOwnerEnv38,
        [...archiveEntries, pinnedRun35, pinnedRun36, pinnedRun37],
        () => null,
        () => null,
      ),
    /budget_run_unauthorized/,
  );
  assert.throws(
    () =>
      priorSpend(
        {
          ...env35,
          GITHUB_HEAD_REF: "codex/voice-e2e-live-provider-001-dev-5",
        },
        archiveEntries,
        () => null,
        () => null,
      ),
    /budget_run_unauthorized/,
  );
  assert.throws(
    () =>
      priorSpend(
        env36,
        [...archiveEntries, run35],
        (r) => (r.number === 35 ? receipt35 : null),
        () => null,
        { dev5Auth: { number: 36, branch: env36.GITHUB_HEAD_REF, micros: 0 } },
      ),
    /budget_spend_mismatch/,
  );
  assert.throws(
    () =>
      priorSpend(
        env36,
        [...archiveEntries, run35],
        (r) => (r.number === 35 ? receipt35 : null),
        () => null,
        {
          dev5Auth: { number: 36, branch: env36.GITHUB_HEAD_REF, micros: 500 },
        },
      ),
    /budget_spend_mismatch/,
  );
  assert.equal(
    priorSpend(
      env36,
      [...archiveEntries, run35],
      (r) => (r.number === 35 ? receipt35 : null),
      () => null,
      { dev5Auth: { number: 36, branch: env36.GITHUB_HEAD_REF, micros: 550 } },
    ),
    550,
  );
  // Single-call failed DEV-5 prefix receipt with stage="finished" is accepted and priced,
  // while non-finished stages ("call_failed", "budget_stop") and calls_complete=false fail closed.
  const singleCallReceipt35 = {
    ...receipt35,
    calls: receipt35.calls.slice(0, 1),
  };
  assert.equal(
    priorSpend(
      env36,
      [...archiveEntries, run35],
      (r) => (r.number === 35 ? singleCallReceipt35 : null),
      () => null,
      { dev5Auth: { number: 36, branch: env36.GITHUB_HEAD_REF, micros: 550 } },
    ),
    550,
  );
  // Non-pinned DEV-5 receipt with calls_complete=false must stay rejected.
  assert.throws(
    () =>
      priorSpend(
        env36,
        [...archiveEntries, run35],
        (r) =>
          r.number === 35
            ? { ...singleCallReceipt35, calls_complete: false }
            : null,
        () => null,
        {
          dev5Auth: {
            number: 36,
            branch: env36.GITHUB_HEAD_REF,
            micros: 550,
          },
        },
      ),
    /budget_receipt_invalid/,
  );
  // Pre-dial midnight_guard receipt counts as zero spend only when calls are empty.
  const midnightGuardReceipt35 = {
    sim_channel: "full_booking",
    mode: "full_booking",
    run_id: String(run35.databaseId),
    candidate_sha: run35.headSha,
    stage: "midnight_guard",
    passed: false,
    prior_micros: 0,
    run_micros: 0,
    cumulative_micros: 0,
    calls: [],
  };
  assert.equal(
    priorSpend(
      env36,
      [...archiveEntries, run35],
      (r) => (r.number === 35 ? midnightGuardReceipt35 : null),
      () => null,
      { dev5Auth: { number: 36, branch: env36.GITHUB_HEAD_REF, micros: 0 } },
    ),
    0,
  );
  assert.throws(
    () =>
      priorSpend(
        env36,
        [...archiveEntries, run35],
        (r) =>
          r.number === 35 ? { ...midnightGuardReceipt35, run_micros: 1 } : null,
        () => null,
        { dev5Auth: { number: 36, branch: env36.GITHUB_HEAD_REF, micros: 0 } },
      ),
    /budget_receipt_invalid/,
  );
  for (const badStage of ["call_failed", "budget_stop"]) {
    assert.throws(
      () =>
        priorSpend(
          env36,
          [...archiveEntries, run35],
          (r) =>
            r.number === 35
              ? { ...singleCallReceipt35, stage: badStage }
              : null,
          () => null,
          {
            dev5Auth: {
              number: 36,
              branch: env36.GITHUB_HEAD_REF,
              micros: 550,
            },
          },
        ),
      /budget_receipt_invalid/,
    );
  }
  // Non-DEV-5 run at 35 is only accepted when GitHub job data proves it was skipped.
  const otherBranch35 = { ...run35, headBranch: "codex/other-task" };
  assert.throws(
    () =>
      priorSpend(
        env36,
        [...archiveEntries, otherBranch35],
        () => null,
        () => [],
        { dev5Auth: { number: 36, branch: env36.GITHUB_HEAD_REF, micros: 0 } },
      ),
    /budget_history_invalid/,
  );
  assert.equal(
    priorSpend(
      env36,
      [...archiveEntries, otherBranch35],
      () => null,
      () => [
        {
          name: "B02, B03 and C01+B04 (ARI loopback, Vertex and private PostGIS)",
          conclusion: "skipped",
          steps: [],
        },
      ],
      { dev5Auth: { number: 36, branch: env36.GITHUB_HEAD_REF, micros: 0 } },
    ),
    0,
  );
});

test("tomorrowTaipeiSlot and matchesTaipeiSlot enforce Asia/Taipei calendar day and exact offset", () => {
  // 2026-12-25T17:00:00Z is 2026-12-26T01:00:00+08:00 -> tomorrow in Taipei is 2026-12-27.
  const nowUtc = Date.parse("2026-12-25T17:00:00Z");
  const b02 = tomorrowTaipeiSlot(nowUtc, B02_PICKUP_TIME);
  const b03 = tomorrowTaipeiSlot(nowUtc, B03_PICKUP_TIME);
  assert.equal(b02.taipeiDate, "2026-12-27");
  assert.equal(b02.iso, "2026-12-27T06:30:00+08:00");
  assert.equal(b02.utcIso, "2026-12-26T22:30:00.000Z");
  assert.equal(b03.iso, "2026-12-27T09:00:00+08:00");
  assert.equal(b03.utcIso, "2026-12-27T01:00:00.000Z");

  assert.equal(matchesTaipeiSlot(b02.utcIso, b02.iso), true);
  assert.equal(matchesTaipeiSlot(b02.iso, b02.utcIso), true);
  // 8-hour UTC mistake must fail.
  assert.equal(matchesTaipeiSlot("2026-12-27T06:30:00Z", b02.iso), false);
  // Missing timezone offset must fail.
  assert.equal(matchesTaipeiSlot("2026-12-27T06:30:00", b02.iso), false);
  assert.equal(
    SCHEDULED_DISPATCH_EXPECTATIONS.includes(scheduledDispatchExpectation),
    true,
  );
});

test("DEV-5 answerQuestion and nextTurn enforce B02 scheduled slot, B03 OTP gating, and C01-B04 two-phase preview", () => {
  const b02Slot = "2026-12-27T06:30:00+08:00";
  const b03Slot = "2026-12-27T09:00:00+08:00";
  const armed = { session: "s", confirmation: "c", sequence: 1, generation: 1 };
  const baseSession = {
    voice_session_id: "s",
    control_owner: "ai",
    dialog_state: "active",
    confirmation_state: "absent",
    active_confirmation_id: null,
    armed_after_playback_seq: null,
    playback_generation: null,
    state: null,
    effect: null,
    timing: null,
    pickup_at: null,
    route_matches: true,
  };
  assert.equal(
    nextTurn({
      scenario: "B02",
      history: [],
      session: baseSession,
      ready: true,
      drained: true,
    }),
    "b02_request",
  );
  assert.equal(
    nextTurn({
      scenario: "B03",
      history: [],
      session: baseSession,
      ready: true,
      drained: true,
    }),
    "b03_request",
  );
  assert.equal(
    nextTurn({
      scenario: "C01-B04",
      history: [],
      session: baseSession,
      ready: true,
      drained: true,
    }),
    "c01_request",
  );
  assert.equal(
    answerQuestion("請問您的手機號碼", ["b03_request"], { scenario: "B03" }),
    "phone",
  );
  assert.equal(
    answerQuestion("請告訴我簡訊驗證碼", ["b03_request", "phone"], {
      scenario: "B03",
      otpAvailable: true,
    }),
    "otp_code",
  );
  assert.equal(
    answerQuestion("請告訴我簡訊驗證碼", ["b03_request", "phone"], {
      scenario: "B03",
      otpAvailable: false,
    }),
    "phone",
  );
  assert.equal(
    answerQuestion("請問您要預約幾點？", ["b02_request"], { scenario: "B02" }),
    "b02_timing",
  );
  assert.equal(
    answerQuestion("請問您要改成幾點？", ["b03_request"], { scenario: "B03" }),
    "b03_timing",
  );
  assert.equal(
    answerQuestion(
      "請問您要預約什麼時間上車？",
      ["b02_request", "pickup", "dropoff"],
      {
        scenario: "B02",
      },
    ),
    "b02_timing",
  );
  assert.equal(
    answerQuestion(
      "请问 您 要 与 说 什么 时间 上车",
      ["b02_request", "pickup", "dropoff"],
      {
        scenario: "B02",
      },
    ),
    "b02_timing",
  );
  assert.equal(
    answerQuestion(
      "請問您要改成幾點上車？",
      ["b03_request", "phone", "otp_code"],
      {
        scenario: "B03",
      },
    ),
    "b03_timing",
  );
  assert.equal(
    answerQuestion("請問您明天幾點上車？", ["b02_request"], {
      scenario: "B02",
    }),
    "b02_timing",
  );
  assert.equal(
    answerQuestion("請問您明天什麼時候上車？", ["b02_request"], {
      scenario: "B02",
    }),
    "b02_timing",
  );
  assert.equal(
    answerQuestion("請問明天預約的上車地點是哪裡？", ["b02_request"], {
      scenario: "B02",
    }),
    "pickup",
  );
  assert.equal(
    answerQuestion("請問您明天要在哪裡上車？", ["b02_request"], {
      scenario: "B02",
    }),
    "pickup",
  );
  assert.equal(
    answerQuestion(
      "明天六點半從中山路一百號上車對嗎",
      ["b02_request", "pickup"],
      {
        scenario: "B02",
      },
    ),
    "affirm",
  );
  assert.equal(
    answerQuestion(
      "請問您要從中山路一百號到中央路二十號，現在出發對嗎？",
      ["b02_request", "pickup", "route"],
      { scenario: "B02" },
    ),
    "b02_timing",
  );
  assert.equal(
    answerQuestion(
      "請問您從中山路一百號到中央路二十號，幾點上車？",
      ["b02_request", "pickup", "route"],
      { scenario: "B02" },
    ),
    "b02_timing",
  );
  assert.equal(
    answerQuestion(
      "請問確認從中山路一百號到中央路二十號嗎？",
      ["b02_request", "pickup", "route"],
      { scenario: "B02" },
    ),
    "b02_timing",
  );
  assert.equal(
    answerQuestion(
      "請問確認明天早上六點半從中山路一百號到中央路二十號嗎？",
      ["b02_request", "pickup", "route"],
      { scenario: "B02" },
    ),
    "affirm",
  );
  assert.equal(
    answerQuestion("請問您的聯絡電話是多少", ["b03_request"], {
      scenario: "B03",
    }),
    "phone",
  );
  assert.equal(
    answerQuestion(
      "我查到您明天早上六點半從中山路一百號上車到中央路二十號下車的預約單，請問要改到幾點？",
      ["b03_request", "phone", "otp_code"],
      { scenario: "B03" },
    ),
    "b03_timing",
  );
  assert.equal(
    answerQuestion(
      "確認要改成明天早上九點上車嗎？",
      ["b03_request", "phone", "otp_code", "b03_timing"],
      { scenario: "B03" },
    ),
    "affirm",
  );
  assert.equal(
    answerQuestion(
      "我查到您明天早上九點從中山路一百號到中央路二十號的預約單，請問確定要取消嗎？",
      ["c01_request", "phone", "otp_code"],
      { scenario: "C01-B04", phase: "c01_preview" },
    ),
    "c01_request",
  );
  assert.equal(
    answerQuestion(
      "確認要取消明天早上九點那張預約單嗎？",
      ["c01_request", "phone", "otp_code", "b04_cancel"],
      { scenario: "C01-B04", phase: "b04_cancel" },
    ),
    "affirm",
  );

  // B02 confirmation requires scheduled + exact Taipei slot.
  const b02Awaiting = {
    ...baseSession,
    confirmation_state: "awaiting_answer",
    active_confirmation_id: "c",
    armed_after_playback_seq: 1,
    playback_generation: 1,
    state: "awaiting_answer",
    effect: "create_booking",
    timing: "scheduled",
    time_zone: "Asia/Taipei",
    pickup_at: b02Slot,
  };
  assert.equal(
    nextTurn({
      scenario: "B02",
      history: ["b02_request"],
      session: b02Awaiting,
      ready: true,
      armed,
      drained: true,
      expectedPickupAt: b02Slot,
    }),
    "confirm",
  );
  assert.equal(
    nextTurn({
      scenario: "B02",
      history: ["b02_request"],
      session: { ...b02Awaiting, pickup_at: "2026-12-27T06:30:00Z" },
      ready: true,
      armed,
      drained: true,
      expectedPickupAt: b02Slot,
    }),
    "reject",
  );
  assert.equal(
    nextTurn({
      scenario: "B02",
      history: ["b02_request"],
      session: { ...b02Awaiting, timing: "on_demand", pickup_at: null },
      ready: true,
      armed,
      drained: true,
      expectedPickupAt: b02Slot,
    }),
    "reject",
  );
  assert.equal(
    nextTurn({
      scenario: "B02",
      history: ["b02_request"],
      session: { ...b02Awaiting, timing: "on_demand", pickup_at: null },
      ready: true,
      armed,
      drained: true,
      expectedPickupAt: b02Slot,
      corrections: 1,
    }),
    null,
  );
  assert.equal(
    nextTurn({
      scenario: "B02",
      history: ["b02_request"],
      session: { ...b02Awaiting, effect: "cancel_booking" },
      ready: true,
      armed,
      drained: true,
      expectedPickupAt: b02Slot,
    }),
    null,
  );
  assert.equal(
    nextTurn({
      scenario: "B02",
      history: ["b02_request"],
      session: {
        ...baseSession,
        confirmation_state: "invalidated",
        active_confirmation_id: null,
      },
      ready: true,
      drained: true,
      question: "請問您要預約什麼時間上車？",
      expectedPickupAt: b02Slot,
      corrections: 1,
      pendingTimingCorrection: true,
    }),
    "b02_timing",
  );
  // C01 preview MUST refuse to confirm even if confirmation slot is armed.
  const cancelAwaiting = {
    ...b02Awaiting,
    effect: "cancel_booking",
    timing: null,
  };
  assert.equal(
    nextTurn({
      scenario: "C01-B04",
      phase: "c01_preview",
      history: ["c01_request"],
      session: cancelAwaiting,
      ready: true,
      armed,
      drained: true,
    }),
    null,
  );
  assert.equal(
    nextTurn({
      scenario: "C01-B04",
      phase: "b04_cancel",
      history: ["c01_request", "b04_cancel"],
      session: cancelAwaiting,
      ready: true,
      armed,
      drained: true,
    }),
    "confirm",
  );
  // B03 confirmation requires change_booking + exact updated slot.
  assert.equal(
    nextTurn({
      scenario: "B03",
      history: ["b03_request"],
      session: { ...b02Awaiting, effect: "change_booking", pickup_at: b03Slot },
      ready: true,
      armed,
      drained: true,
      expectedPickupAt: b03Slot,
    }),
    "confirm",
  );
  assert.equal(
    formatOtpSpeech("482917"),
    "簡訊驗證碼是，四、八、二、九、一、七。",
  );
  assert.throws(() => formatOtpSpeech("12345"), /invalid_otp/);
});

test("DEV-5 converse aborts immediately on C01 preview confirmation or unauthorized mutation", async () => {
  const silence = Buffer.alloc(160, 0xff);
  const tone = Buffer.alloc(160, 0x10);
  const makeHarness = (scenario, api, sessionState) => {
    const report = {
      scenario,
      stage: "init",
      api,
      turns: [],
      diagnostics: {},
    };
    const live = {
      ready: true,
      busy: false,
      completed: 0,
      mediaSession: "s1",
      channel: "ch1",
      connection: "conn1",
      prompts: [],
    };
    const bridge = {
      ariServer: {
        core: { getMediaAudioSummary: () => ({ buffering_markers_count: 1 }) },
      },
    };
    const rx = {
      count: 0,
      since: (from) => (from === 0 && rx.count > 0 ? tone : silence),
    };
    const playback = { drained: true };
    const queue = [];
    const timer = setInterval(() => {
      if (queue.length) queue.shift();
    }, 1);
    const clips = new Map(dev5Branches.map((b) => [b, [tone, silence]]));
    const store = {
      readSlot: async () => sessionState,
      capturePresentation: async () => {
        throw Error("should_not_capture");
      },
      publicState: (s) => s,
      readCancelPreviewSnapshot: async () => {
        throw Error("should_not_preview");
      },
    };
    return { report, live, bridge, rx, playback, queue, timer, clips, store };
  };

  // Case 1: C01 preview calls present_confirmation (outcome=ok or error) with no order mutation
  // -> immediate stop marked as preview_violation, NOT unauthorized_mutation.
  for (const outcome of ["ok", "error"]) {
    const c1 = makeHarness(
      "C01-B04",
      [{ tool_name: "present_confirmation", outcome }],
      {
        voice_session_id: "s1",
        control_owner: "ai",
        dialog_state: "active",
        confirmation_state: "absent",
        active_confirmation_id: null,
        receipt_status: null,
        call_has_commit_receipt: false,
        order_version: 5,
        order_status: "driver_accepted",
      },
    );
    try {
      await assert.rejects(
        converse({
          run: {},
          fixture: {},
          clips: c1.clips,
          bridge: c1.bridge,
          live: c1.live,
          report: c1.report,
          rx: c1.rx,
          playback: c1.playback,
          queue: c1.queue,
          signal: AbortSignal.timeout(3000),
          store: c1.store,
          lifecycle: {
            orderId: "o1",
            orderVersion: 5,
            orderStatus: "driver_accepted",
          },
        }),
        /unauthorized_preview_confirmation/,
      );
      assert.equal(c1.report.preview_violation, true, outcome);
      assert.equal(c1.report.unauthorized_mutation, undefined, outcome);
      assert.equal(c1.report.dispatch_state_changed, undefined, outcome);
      assert.equal(
        c1.report.stall_code,
        "unauthorized_preview_confirmation",
        outcome,
      );
    } finally {
      clearInterval(c1.timer);
    }
  }

  // Case 1c: C01 preview with present_confirmation AND an actual order mutation
  // MUST escalate to unauthorized_mutation.
  const c1c = makeHarness(
    "C01-B04",
    [{ tool_name: "present_confirmation", outcome: "ok" }],
    {
      voice_session_id: "s1",
      control_owner: "ai",
      dialog_state: "active",
      confirmation_state: "absent",
      active_confirmation_id: null,
      receipt_status: null,
      call_has_commit_receipt: true,
      order_version: 5,
      order_status: "driver_accepted",
    },
  );
  try {
    await assert.rejects(
      converse({
        run: {},
        fixture: {},
        clips: c1c.clips,
        bridge: c1c.bridge,
        live: c1c.live,
        report: c1c.report,
        rx: c1c.rx,
        playback: c1c.playback,
        queue: c1c.queue,
        signal: AbortSignal.timeout(3000),
        store: c1c.store,
        lifecycle: {
          orderId: "o1",
          orderVersion: 5,
          orderStatus: "driver_accepted",
        },
      }),
      /unauthorized_mutation/,
    );
    assert.equal(c1c.report.unauthorized_mutation, true);
    assert.equal(c1c.report.preview_violation, undefined);
    assert.equal(c1c.report.stall_code, "unauthorized_mutation");
  } finally {
    clearInterval(c1c.timer);
  }

  // Case 1d: C01 Case 1c WITH handoff_queued=true + cancelled v6 MUST prioritize
  // unauthorized_mutation over handoff_wait, call onProgress, and fail verdict().
  const c1d = makeHarness(
    "C01-B04",
    [{ tool_name: "present_confirmation", outcome: "ok" }],
    {
      voice_session_id: "s1",
      control_owner: "ai",
      dialog_state: "active",
      confirmation_state: "absent",
      active_confirmation_id: null,
      receipt_status: null,
      call_has_commit_receipt: true,
      order_version: 6,
      order_status: "cancelled",
      handoff_queued: true,
    },
  );
  const c1dProgress = [];
  try {
    await assert.rejects(
      converse({
        run: {},
        fixture: {},
        clips: c1d.clips,
        bridge: c1d.bridge,
        live: c1d.live,
        report: c1d.report,
        rx: c1d.rx,
        playback: c1d.playback,
        queue: c1d.queue,
        signal: AbortSignal.timeout(3000),
        store: c1d.store,
        onProgress: () => c1dProgress.push({
          unauthorized_mutation: c1d.report.unauthorized_mutation,
          stall_code: c1d.report.stall_code,
        }),
        lifecycle: {
          orderId: "o1",
          orderVersion: 5,
          orderStatus: "driver_accepted",
        },
      }),
      /unauthorized_mutation/,
    );
    assert.equal(c1d.report.unauthorized_mutation, true);
    assert.equal(c1d.report.preview_violation, undefined);
    assert.equal(c1d.report.stall_code, "unauthorized_mutation");
    assert.equal(
      c1dProgress.some((p) => p.unauthorized_mutation === true && p.stall_code === "unauthorized_mutation"),
      true,
    );
    assert.equal(verdict(c1d.report), false);
  } finally {
    clearInterval(c1d.timer);
  }

  // Case 2: dispatch timeout bumps version/status WITHOUT unauthorized pickup/passenger/cancel change.
  const c2 = makeHarness("B03", [], {
    voice_session_id: "s1",
    control_owner: "ai",
    dialog_state: "active",
    confirmation_state: "absent",
    active_confirmation_id: null,
    receipt_status: null,
    call_has_commit_receipt: false,
    order_version: 3,
    order_status: "redispatch_queue",
    order_pickup_at: "2026-12-27T06:30:00+08:00",
    order_reservation_window_start: "2026-12-27T06:30:00+08:00",
    order_qualification_requested_at: "2026-12-27T06:30:00+08:00",
    order_passenger_sha256: "pax_hash_1",
  });
  try {
    await assert.rejects(
      converse({
        run: {},
        fixture: {},
        clips: c2.clips,
        bridge: c2.bridge,
        live: c2.live,
        report: c2.report,
        rx: c2.rx,
        playback: c2.playback,
        queue: c2.queue,
        signal: AbortSignal.timeout(3000),
        store: c2.store,
        lifecycle: {
          orderId: "o1",
          orderVersion: 2,
          orderStatus: "assigned",
          pickupAt: "2026-12-27T06:30:00+08:00",
          passengerHash: "pax_hash_1",
        },
      }),
      /dispatch_state_changed/,
    );
    assert.equal(c2.report.unauthorized_mutation, undefined);
    assert.equal(c2.report.dispatch_state_changed, true);
    assert.equal(c2.report.stall_code, "dispatch_state_changed");
  } finally {
    clearInterval(c2.timer);
  }

  // Case 3: unauthorized mutation (pickup/passenger/cancelled/commit receipt) MUST flag unauthorized_mutation.
  const baseLifecycle = {
    orderId: "o1",
    orderVersion: 3,
    orderStatus: "driver_accepted",
    pickupAt: "2026-12-27T06:30:00+08:00",
    passengerHash: "pax_hash_1",
  };
  const baseSession = {
    voice_session_id: "s1",
    confirmation_state: "absent",
    active_confirmation_id: null,
    receipt_status: null,
    call_has_commit_receipt: false,
    order_version: 3,
    order_status: "driver_accepted",
    order_pickup_at: "2026-12-27T06:30:00+08:00",
    order_reservation_window_start: "2026-12-27T06:30:00+08:00",
    order_qualification_requested_at: "2026-12-27T06:30:00+08:00",
    order_passenger_sha256: "pax_hash_1",
  };
  assert.equal(
    classifyPreConfirmationDrift({
      phase: undefined,
      session: baseSession,
      api: [],
      lifecycle: baseLifecycle,
    }),
    null,
  );
  // Equivalent timezone instants across both pickup fields must still pass.
  assert.equal(
    classifyPreConfirmationDrift({
      phase: undefined,
      session: {
        ...baseSession,
        order_pickup_at: "2026-12-26T22:30:00.000Z",
        order_reservation_window_start: "2026-12-26T22:30:00.000Z",
        order_qualification_requested_at: "2026-12-27T06:30:00+08:00",
      },
      api: [],
      lifecycle: baseLifecycle,
    }),
    null,
  );
  assert.deepEqual(
    classifyPreConfirmationDrift({
      phase: "c01_preview",
      session: baseSession,
      api: [{ tool_name: "present_confirmation", outcome: "error" }],
      lifecycle: baseLifecycle,
    }),
    {
      kind: "preview_violation",
      code: "unauthorized_preview_confirmation",
      unauthorized: false,
    },
  );
  assert.deepEqual(
    classifyPreConfirmationDrift({
      phase: undefined,
      session: {
        ...baseSession,
        order_version: 4,
        order_status: "redispatch_queue",
      },
      api: [],
      lifecycle: baseLifecycle,
    }),
    {
      kind: "dispatch_state_changed",
      code: "dispatch_state_changed",
      unauthorized: false,
    },
  );
  for (const mutated of [
    { call_has_commit_receipt: true },
    { receipt_status: "succeeded" },
    { order_version: 4, order_pickup_at: "2026-12-27T09:00:00+08:00" },
    { order_version: 4, order_passenger_sha256: "pax_hash_other" },
    { order_version: 4, order_status: "cancelled" },
    { order_pickup_at: null },
    { order_pickup_at: "" },
    { order_reservation_window_start: null },
    { order_reservation_window_start: "" },
    { order_reservation_window_start: "2026-12-27T09:00:00+08:00" },
    { order_qualification_requested_at: null },
    { order_qualification_requested_at: "" },
    { order_qualification_requested_at: "2026-12-27T09:00:00+08:00" },
    { order_passenger_sha256: null },
    { order_passenger_sha256: "" },
  ]) {
    assert.deepEqual(
      classifyPreConfirmationDrift({
        phase: undefined,
        session: { ...baseSession, ...mutated },
        api: [],
        lifecycle: baseLifecycle,
      }),
      {
        kind: "unauthorized_mutation",
        code: "unauthorized_mutation",
        unauthorized: true,
      },
    );
  }

  // Case 4: readSlot stays unchanged while readCancelPreviewSnapshot observes a
  // mutation/confirmation-violation/dispatch-drift between the two reads.
  const runPreviewWithDbSnapshot = async (mockTxHandler, lifecycleOverrides = {}) => {
    const report = {
      scenario: "C01-B04",
      stage: "init",
      api: [],
      turns: [],
      diagnostics: {},
    };
    const live = {
      ready: true,
      busy: false,
      completed: 0,
      mediaSession: "s1",
      channel: "ch1",
      connection: "conn1",
      prompts: [],
    };
    const bridge = {
      ariServer: {
        core: { getMediaAudioSummary: () => ({ buffering_markers_count: 1 }) },
      },
    };
    const rx = {
      count: 0,
      since: (from) => (from === 0 && rx.count > 0 ? tone : silence),
    };
    const playback = { drained: true };
    const queue = [];
    const timer = setInterval(() => {
      if (queue.length) queue.shift();
      if (report.turns.length === 1 && !report.api.length) {
        report.api.push({
          tool_name: "prepare_booking_cancellation",
          outcome: "ok",
        });
        rx.count = 10;
        live.completed = 1;
      }
    }, 2);
    const clips = new Map(dev5Branches.map((b) => [b, [tone, silence]]));
    const store = {
      readSlot: async () => ({
        voice_session_id: "s1",
        session_version: 1,
        control_owner: "ai",
        dialog_state: "active",
        confirmation_state: "absent",
        active_confirmation_id: null,
        receipt_status: null,
        call_has_commit_receipt: false,
        order_version: 5,
        order_status: "driver_accepted",
        order_pickup_at: "2026-12-27T06:30:00+08:00",
        order_reservation_window_start: "2026-12-27T06:30:00+08:00",
        order_qualification_requested_at: "2026-12-27T06:30:00+08:00",
        order_passenger_sha256: createHash("sha256")
          .update(JSON.stringify({ name: "Voice Caller", phone: "+886900000000" }))
          .digest("hex"),
      }),
      capturePresentation: async () => {
        throw Error("should_not_capture");
      },
      publicState: (s) => s,
      readCancelPreviewSnapshot: (r, f, input) =>
        db.readCancelPreviewSnapshot(
          { database: { withTransaction: async (fn) => fn({ query: mockTxHandler }) } },
          f,
          input,
        ),
    };
    const progressEvents = [];
    try {
      await converse({
        run: {},
        fixture: {},
        clips,
        bridge,
        live,
        report,
        rx,
        playback,
        queue,
        signal: AbortSignal.timeout(500),
        store,
        listen: () => ({
          write() {},
          finish: async () => "目前無法確定取消費用金額，需要由客服確認。",
          stop() {},
        }),
        onProgress: () =>
          progressEvents.push({
            unauthorized_mutation: report.unauthorized_mutation,
            preview_violation: report.preview_violation,
            dispatch_state_changed: report.dispatch_state_changed,
            stall_code: report.stall_code,
          }),
        lifecycle: {
          orderId: "o1",
          orderVersion: 5,
          orderStatus: "driver_accepted",
          pickupAt: "2026-12-27T06:30:00+08:00",
          passengerHash: createHash("sha256")
            .update(JSON.stringify({ name: "Voice Caller", phone: "+886900000000" }))
            .digest("hex"),
          dispatchResources: { jobId: "j1", assignmentId: "a1", taskId: "t1" },
          ...lifecycleOverrides,
        },
      });
    } catch (error) {
      return { error, report, progressEvents };
    } finally {
      clearInterval(timer);
    }
    return { error: null, report, progressEvents };
  };
  const makePreviewTx = ({
    proposalStatus = "prepared",
    confirmationCount = 0,
    cancelReceiptCount = 0,
    orderStatus = "driver_accepted",
    orderVersion = 5,
    orderRecordStatus = orderStatus,
    orderRecordId = "o1",
    passenger = { name: "Voice Caller", phone: "+886900000000" },
    pickupAt = "2026-12-27T06:30:00+08:00",
    qualificationRequestedAt = "2026-12-27T06:30:00+08:00",
    jobRecordStatus = "assigned",
    assignmentRecordStatus = "accepted",
    taskRecordStatus = "accepted",
    taskRecordAssignmentId = "a1",
  }) => async (sql) => {
    if (sql.includes("SET TRANSACTION")) return { rows: [] };
    if (sql.includes("FROM voice.proposal"))
      return {
        rows: [
          {
            proposal_ref: "p1",
            status: proposalStatus,
            policy_version: "cancel-policy-v1:test",
            identity_grant_ref: "g1",
            amount_minor: null,
            currency: "TWD",
            amount_basis: "estimate",
            created_at: new Date(Date.now() - 10_000).toISOString(),
            expires_at: new Date(Date.now() + 180_000).toISOString(),
            proposal_current: true,
            authoritative_readback:
              "請確認是否取消訂單 O 1：尚未取得確定取消費用快照（費用依實際產品條款與派車階段為準，不能預先宣稱免費）。",
            payload: {
              bookingRef: "o1",
              expectedAggregateVersion: 5,
              feeKnown: false,
              feeMinor: null,
            },
          },
        ],
      };
    if (sql.includes("JOIN voice.resource_scope r ON"))
      return {
        rows: [
          {
            scope_id: "sc1",
            brand_id: "b1",
            operating_unit_id: null,
            runtime_mapping: {},
            scope_updated_at: "2026-12-30T00:00:00.000Z",
          },
        ],
      };
    if (sql.includes("FROM voice.identity_grant"))
      return {
        rows: [
          {
            grant_id: "gid1",
            grant_ref: "g1",
            verified_method: "sms_otp",
            account_verified: true,
            allowed_resource_refs: ["o1"],
            created_at: "2026-12-31T00:00:00.000Z",
            expires_at: new Date(Date.now() + 3_600_000).toISOString(),
            revoked_at: null,
          },
        ],
      };
    if (sql.includes("FROM voice.confirmation"))
      return { rows: [{ count: confirmationCount }] };
    if (sql.includes("FROM voice.command_receipt") && !sql.includes("FROM ops.phase1_owned_orders"))
      return { rows: [{ count: cancelReceiptCount }] };
    const basePreviewOrderRecord = {
      orderId: orderRecordId,
      status: orderRecordStatus,
      orderSource: "phone",
      serviceBucket: "standard_taxi",
      createdAt: "2026-12-26T22:00:00.000Z",
      brandId: "b1",
      resourceScopeId: "sc1",
      operatingUnitId: null,
      tenantId: null,
      runtimeProfileCode: "test",
      timingMode: "scheduled",
      dispatchSemantics: "reservation",
      serviceProductCode: "taxi_reservation",
      aggregateVersion: orderVersion,
      reservationWindowStart: pickupAt,
      reservationWindowEnd: "2026-12-27T07:00:00+08:00",
      reservationHoldStatus: "released",
      reservationHoldId: "hold-1",
      reservationHoldExpiresAt: "2026-12-26T22:00:00.000Z",
      bookingQualification: { requestedAt: qualificationRequestedAt },
      bookingRequirements: {
        passengerCount: 1,
        passengerContact: passenger,
        bookerContact: passenger,
      },
      passenger,
    };
    if (sql.includes("FROM ops.phase1_owned_orders"))
      return {
        rows: [
          {
            order_id: "o1",
            status: orderStatus,
            aggregate_version: orderVersion,
            order_source: "phone",
            service_bucket: "standard_taxi",
            created_at: "2026-12-26T22:00:00.000Z",
            timing_mode: "scheduled",
            dispatch_semantics: "reservation",
            service_product_code: "taxi_reservation",
            runtime_profile_code: "test",
            record: basePreviewOrderRecord,
            receipt_brand_id: "b1",
          },
        ],
      };
    if (sql.includes("FROM ops.phase1_dispatch_jobs"))
      return {
        rows: [
          {
            dispatch_job_id: "j1",
            order_id: "o1",
            status: "assigned",
            record: { dispatchJobId: "j1", orderId: "o1", status: jobRecordStatus },
          },
        ],
      };
    if (sql.includes("FROM ops.phase1_dispatch_assignments"))
      return {
        rows: [
          {
            assignment_id: "a1",
            dispatch_job_id: "j1",
            order_id: "o1",
            task_id: "t1",
            status: "accepted",
            record: {
              assignmentId: "a1",
              dispatchJobId: "j1",
              orderId: "o1",
              taskId: "t1",
              driverId: "d1",
              vehicleId: "v1",
              status: assignmentRecordStatus,
              serviceProductCode: "taxi_reservation",
              bookingQualification: { requestedAt: qualificationRequestedAt },
              bookingRequirements: {
                passengerCount: 1,
                passengerContact: passenger,
                bookerContact: passenger,
              },
            },
          },
        ],
      };
    if (sql.includes("FROM ops.phase1_driver_tasks"))
      return {
        rows: [
          {
            task_id: "t1",
            order_id: "o1",
            assignment_id: "a1",
            dispatch_job_id: "j1",
            status: "accepted",
            record: {
              taskId: "t1",
              orderId: "o1",
              assignmentId: taskRecordAssignmentId,
              dispatchJobId: "j1",
              driverId: "d1",
              vehicleId: "v1",
              status: taskRecordStatus,
              serviceProductCode: "taxi_reservation",
              bookingQualification: { requestedAt: qualificationRequestedAt },
              bookingRequirements: {
                passengerCount: 1,
                passengerContact: passenger,
                bookerContact: passenger,
              },
            },
          },
        ],
      };
    if (sql.includes("FROM ops.dispatch_resource_reservations"))
      return {
        rows: [
          {
            reservation_id: "r1",
            resource_type: "driver",
            resource_id: "d1",
            order_id: "o1",
            assignment_id: "a1",
            reservation_group_id: "rg1",
            status: "occupied",
          },
          {
            reservation_id: "r2",
            resource_type: "vehicle",
            resource_id: "v1",
            order_id: "o1",
            assignment_id: "a1",
            reservation_group_id: "rg1",
            status: "occupied",
          },
        ],
      };
    return { rows: [] };
  };

  for (const [label, txOpts] of [
    ["cancelReceiptCount=1", { cancelReceiptCount: 1 }],
    ["order cancelled with consumed proposal", { proposalStatus: "consumed", orderStatus: "cancelled", orderVersion: 6 }],
    ["order.record.status cancelled only", { orderRecordStatus: "cancelled" }],
    ["passenger nulled", { passenger: null }],
    ["pickup nulled (both)", { pickupAt: null, qualificationRequestedAt: null }],
    ["reservationWindowStart nulled only", { pickupAt: null }],
    ["reservationWindowStart shifted only", { pickupAt: "2026-12-26T22:00:00.000Z" }],
    ["bookingQualification.requestedAt nulled only", { qualificationRequestedAt: null }],
    ["bookingQualification.requestedAt shifted only", { qualificationRequestedAt: "2026-12-26T22:00:00.000Z" }],
  ]) {
    const res = await runPreviewWithDbSnapshot(makePreviewTx(txOpts));
    assert.equal(res.error?.message, "unauthorized_mutation", label);
    assert.equal(res.report.unauthorized_mutation, true, label);
    assert.equal(res.report.stall_code, "unauthorized_mutation", label);
    assert.equal(res.report.turns.some((t) => t.branch === "b04_cancel"), false, label);
    assert.equal(res.progressEvents.some((p) => p.unauthorized_mutation === true), true, label);
    assert.equal(verdict(res.report), false, label);
  }
  // Dual-status order drift (non-cancelled) and dispatch record.status / ID mismatch stop before b04_cancel.
  const orderRecDrift = await runPreviewWithDbSnapshot(
    makePreviewTx({ orderRecordStatus: "assigned" }),
  );
  assert.equal(orderRecDrift.error?.message, "dispatch_state_changed");
  assert.equal(orderRecDrift.report.dispatch_state_changed, true);
  assert.equal(orderRecDrift.report.unauthorized_mutation, undefined);
  assert.equal(orderRecDrift.report.turns.some((t) => t.branch === "b04_cancel"), false);

  const orderRecIdDrift = await runPreviewWithDbSnapshot(
    makePreviewTx({ orderRecordId: "o2" }),
  );
  assert.equal(orderRecIdDrift.error?.message, "dispatch_state_changed");
  assert.equal(orderRecIdDrift.report.dispatch_state_changed, true);
  assert.equal(orderRecIdDrift.report.unauthorized_mutation, undefined);
  assert.equal(orderRecIdDrift.report.turns.some((t) => t.branch === "b04_cancel"), false);

  for (const [label, txOpts] of [
    ["assignment.record.status=cancelled", { assignmentRecordStatus: "cancelled" }],
    ["task.record.status=cancelled", { taskRecordStatus: "cancelled" }],
    ["job.record.status=closed", { jobRecordStatus: "closed" }],
    ["task.record.assignmentId=other", { taskRecordAssignmentId: "other" }],
  ]) {
    const res = await runPreviewWithDbSnapshot(makePreviewTx(txOpts));
    assert.equal(res.error?.message, "preview_released_dispatch_resources", label);
    assert.equal(res.report.unauthorized_mutation, undefined, label);
    assert.equal(res.report.turns.some((t) => t.branch === "b04_cancel"), false, label);
  }

  // classifyPreConfirmationDrift detects order_record_status / order_record_id mismatch.
  assert.deepEqual(
    classifyPreConfirmationDrift({
      phase: "c01_preview",
      session: { ...baseSession, order_record_status: "cancelled", order_record_id: "o1" },
      api: [],
      lifecycle: baseLifecycle,
    }),
    { kind: "unauthorized_mutation", code: "unauthorized_mutation", unauthorized: true },
  );
  assert.deepEqual(
    classifyPreConfirmationDrift({
      phase: "c01_preview",
      session: { ...baseSession, order_record_status: "assigned", order_record_id: "o1" },
      api: [],
      lifecycle: baseLifecycle,
    }),
    { kind: "dispatch_state_changed", code: "dispatch_state_changed", unauthorized: false },
  );
  assert.deepEqual(
    classifyPreConfirmationDrift({
      phase: "c01_preview",
      session: { ...baseSession, order_record_status: "driver_accepted", order_record_id: "o2" },
      api: [],
      lifecycle: baseLifecycle,
    }),
    { kind: "dispatch_state_changed", code: "dispatch_state_changed", unauthorized: false },
  );
  // Equivalent timezone across both fields passes preview and advances to b04_cancel.
  const eqTzOk = await runPreviewWithDbSnapshot(
    makePreviewTx({
      pickupAt: "2026-12-26T22:30:00.000Z",
      qualificationRequestedAt: "2026-12-27T06:30:00+08:00",
    }),
  );
  assert.equal(eqTzOk.report.unauthorized_mutation, undefined);
  assert.equal(eqTzOk.report.preview_verified, true);
  assert.equal(eqTzOk.report.turns.some((t) => t.branch === "b04_cancel"), true);

  // readSlotInExecutor exposes both columns separately and refuses coalesce masking.
  for (const [label, ws, qr, expectedPickup] of [
    ["matching same tz", "2027-01-01T01:00:00.000Z", "2027-01-01T01:00:00.000Z", "2027-01-01T01:00:00.000Z"],
    ["matching eq tz", "2027-01-01T01:00:00.000Z", "2027-01-01T09:00:00+08:00", "2027-01-01T01:00:00.000Z"],
    ["ws null only", null, "2027-01-01T01:00:00.000Z", null],
    ["qr null only", "2027-01-01T01:00:00.000Z", null, null],
    ["qr shifted only", "2027-01-01T01:00:00.000Z", "2026-12-31T22:30:00.000Z", null],
  ]) {
    const slot = await db.readSlotInExecutor(
      {
        query: async () => ({
          rows: [
            {
              voice_session_id: "s1",
              call_id: "call1",
              input_epoch: 0,
              dialog_state: "active",
              media_state: "active",
              control_owner: "ai",
              confirmation_state: "absent",
              session_version: 1,
              caller_present: true,
              handoff_queued: false,
              active_confirmation_id: null,
              confirmation_id: null,
              state: null,
              decision: null,
              armed_after_playback_seq: null,
              playback_generation: null,
              readback_playback_id: null,
              proposal_id: null,
              confirmation_purpose: null,
              effect: null,
              timing: null,
              pickup_at: null,
              route_matches: null,
              intent_id: null,
              proposal_ref: null,
              operation_ref: null,
              proposal_status: null,
              proposal_current: null,
              proposal_payload: null,
              receipt_status: null,
              order_id: null,
              order_status: "driver_accepted",
              order_aggregate_version: 5,
              order_timing_mode: "scheduled",
              order_dispatch_semantics: "reservation",
              order_service_product_code: "taxi_reservation",
              order_runtime_profile_code: "ordinary_taxi",
              order_record: {
                orderId: "o1",
                status: "driver_accepted",
                aggregateVersion: 5,
                timingMode: "scheduled",
                dispatchSemantics: "reservation",
                serviceProductCode: "taxi_reservation",
                runtimeProfileCode: "ordinary_taxi",
                reservationWindowStart: ws,
                bookingQualification: { requestedAt: qr },
                passenger: { name: "Voice Caller" },
              },
              call_has_commit_receipt: false,
              has_unarmed_cancel_preview: false,
              identity_grant_count: 1,
              work_status: null,
              job_id: null,
            },
          ],
        }),
      },
      { providerAccountId: "pa", scopeId: "sc", lineBindingId: "lb" },
      "ch1",
    );
    assert.equal(slot.order_reservation_window_start, ws, label);
    assert.equal(slot.order_qualification_requested_at, qr, label);
    assert.equal(slot.order_pickup_at, expectedPickup, label);
  }

  // readOrderBaseline exposes both pickup fields and nulls pickupAt on split/missing.
  for (const [label, ws, qr, expectedPickup] of [
    ["baseline matching eq tz", "2027-01-01T01:00:00.000Z", "2027-01-01T09:00:00+08:00", "2027-01-01T01:00:00.000Z"],
    ["baseline ws null only", null, "2027-01-01T01:00:00.000Z", null],
    ["baseline qr shifted only", "2027-01-01T01:00:00.000Z", "2026-12-31T22:30:00.000Z", null],
  ]) {
    const baseline = await db.readOrderBaseline(
      {
        database: {
          withTransaction: async (fn) =>
            fn({
              query: async (sql) => {
                if (sql.includes("FROM ops.phase1_owned_orders"))
                  return {
                    rows: [
                      {
                        order_id: "o1",
                        status: "driver_accepted",
                        aggregate_version: 5,
                        order_source: "phone",
                        service_bucket: "standard_taxi",
                        created_at: "2026-12-31T01:00:00.000Z",
                        timing_mode: "scheduled",
                        dispatch_semantics: "reservation",
                        service_product_code: "taxi_reservation",
                        runtime_profile_code: "ordinary_taxi",
                        record: {
                          orderId: "o1",
                          status: "driver_accepted",
                          aggregateVersion: 5,
                          orderSource: "phone",
                          serviceBucket: "standard_taxi",
                          createdAt: "2026-12-31T01:00:00.000Z",
                          timingMode: "scheduled",
                          dispatchSemantics: "reservation",
                          serviceProductCode: "taxi_reservation",
                          runtimeProfileCode: "ordinary_taxi",
                          reservationWindowStart: ws,
                          bookingQualification: { requestedAt: qr },
                          passenger: { name: "Voice Caller" },
                        },
                      },
                    ],
                  };
                return { rows: [] };
              },
            }),
        },
      },
      "o1",
    );
    assert.equal(baseline.reservationWindowStart, ws, label);
    assert.equal(baseline.qualificationRequestedAt, qr, label);
    assert.equal(baseline.pickupAt, expectedPickup, label);
    assert.equal(baseline.orderStatusConsistent, true, label);
  }
  // readOrderBaseline flags mismatched record.status / record.assignmentId.
  for (const [label, ordRecStatus, jobRecStatus, asgRecStatus, taskRecStatus, taskRecAsgId, expectOrderOk, expectLinked] of [
    ["baseline dual consistent", "driver_accepted", "assigned", "accepted", "accepted", "a1", true, true],
    ["baseline order.record.status mismatch", "cancelled", "assigned", "accepted", "accepted", "a1", false, true],
    ["baseline job.record.status mismatch", "driver_accepted", "closed", "accepted", "accepted", "a1", true, false],
    ["baseline asg.record.status mismatch", "driver_accepted", "assigned", "cancelled", "accepted", "a1", true, false],
    ["baseline task.record.status mismatch", "driver_accepted", "assigned", "accepted", "cancelled", "a1", true, false],
    ["baseline task.record.assignmentId mismatch", "driver_accepted", "assigned", "accepted", "accepted", "other", true, false],
  ]) {
    const bl = await db.readOrderBaseline(
      {
        database: {
          withTransaction: async (fn) =>
            fn({
              query: async (sql) => {
                if (sql.includes("FROM ops.phase1_owned_orders"))
                  return { rows: [{ order_id: "o1", status: "driver_accepted", aggregate_version: 5, order_source: "phone", service_bucket: "standard_taxi", created_at: "2026-12-31T01:00:00.000Z", timing_mode: "scheduled", dispatch_semantics: "reservation", service_product_code: "taxi_reservation", runtime_profile_code: "ordinary_taxi", record: { orderId: "o1", status: ordRecStatus, aggregateVersion: 5, orderSource: "phone", serviceBucket: "standard_taxi", createdAt: "2026-12-31T01:00:00.000Z", timingMode: "scheduled", dispatchSemantics: "reservation", serviceProductCode: "taxi_reservation", runtimeProfileCode: "ordinary_taxi", reservationWindowStart: "2027-01-01T01:00:00.000Z", bookingQualification: { requestedAt: "2027-01-01T01:00:00.000Z" }, passenger: {} } }] };
                if (sql.includes("FROM ops.phase1_dispatch_jobs"))
                  return { rows: [{ dispatch_job_id: "j1", order_id: "o1", status: "assigned", record: { dispatchJobId: "j1", orderId: "o1", status: jobRecStatus } }] };
                if (sql.includes("FROM ops.phase1_dispatch_assignments"))
                  return { rows: [{ assignment_id: "a1", dispatch_job_id: "j1", order_id: "o1", task_id: "t1", status: "accepted", record: { assignmentId: "a1", dispatchJobId: "j1", orderId: "o1", taskId: "t1", driverId: "d1", vehicleId: "v1", status: asgRecStatus } }] };
                if (sql.includes("FROM ops.phase1_driver_tasks"))
                  return { rows: [{ task_id: "t1", order_id: "o1", assignment_id: "a1", dispatch_job_id: "j1", status: "accepted", record: { taskId: "t1", orderId: "o1", assignmentId: taskRecAsgId, dispatchJobId: "j1", driverId: "d1", vehicleId: "v1", status: taskRecStatus } }] };
                return { rows: [] };
              },
            }),
        },
      },
      "o1",
    );
    assert.equal(bl.orderStatusConsistent, expectOrderOk, label);
    assert.equal(bl.dispatchLinked, expectLinked, label);
  }
  const confOnly = await runPreviewWithDbSnapshot(makePreviewTx({ confirmationCount: 1 }));
  assert.equal(confOnly.error?.message, "unauthorized_preview_confirmation");
  assert.equal(confOnly.report.preview_violation, true);
  assert.equal(confOnly.report.unauthorized_mutation, undefined);
  assert.equal(confOnly.report.stall_code, "unauthorized_preview_confirmation");
  assert.equal(confOnly.report.turns.some((t) => t.branch === "b04_cancel"), false);
  assert.equal(confOnly.progressEvents.some((p) => p.preview_violation === true), true);

  const driftOnly = await runPreviewWithDbSnapshot(
    makePreviewTx({ orderStatus: "redispatch_queue", orderVersion: 6 }),
  );
  assert.equal(driftOnly.error?.message, "dispatch_state_changed");
  assert.equal(driftOnly.report.dispatch_state_changed, true);
  assert.equal(driftOnly.report.unauthorized_mutation, undefined);
  assert.equal(driftOnly.report.preview_violation, undefined);
  assert.equal(driftOnly.report.stall_code, "dispatch_state_changed");
  assert.equal(driftOnly.report.turns.some((t) => t.branch === "b04_cancel"), false);
  assert.equal(driftOnly.progressEvents.some((p) => p.dispatch_state_changed === true), true);
  assert.equal(
    stallCode({
      error: Error("preview_released_dispatch_resources"),
      session: null,
      completed: 0,
      packets: 0,
    }),
    "preview_released_dispatch_resources",
  );
  assert.equal(
    stallCode({
      error: Error("dispatch_state_changed"),
      session: null,
      completed: 0,
      packets: 0,
    }),
    "dispatch_state_changed",
  );
  assert.equal(
    stallCode({
      error: Error("cancel_fee_not_answered"),
      session: null,
      completed: 0,
      packets: 0,
    }),
    "cancel_fee_not_answered",
  );
});

test("DEV-5 verdict checks cross-call OTP tools, preview snapshot, unauthorized_mutation, and dispatch modes", () => {
  const mkBase = (scenario, extraTools, lastBranch = "confirm") => ({
    scenario,
    invite: 200,
    bye: 200,
    tx: { audible: 10 },
    rx: { audible: 10, lost: false, packets: 5 },
    forwarded: 5,
    playback: {
      received_frames: 5,
      confirmation_sha256: "cf",
      proposal_sha256: "pr",
    },
    answers: { given: 1, answers: [{ start_ms: 1 }] },
    turns: [
      { branch: "init", after_rx_packets: 0 },
      { branch: lastBranch, after_rx_packets: 5 },
    ],
    final_session: { handoff_queued: false },
    session: { session_sha256: "sess" },
    decision: { role: "confirmation", source_count: 1 },
    connections: 2,
    diagnostics: {
      connections_by_role: { dialogue: 1, confirmation: 1 },
      tool_calls: [
        {
          tool: "respond_to_confirmation",
          accepted: true,
          role: "confirmation",
          socket: 2,
          decision: "confirm",
        },
      ],
      location_calls: [
        {
          tool: "prepare_booking",
          succeeded: true,
          pickup_ref_selected: true,
          dropoff_ref_selected: true,
        },
      ],
    },
    api: [
      { kind: "pbx_admission", status_code: 201 },
      ...extraTools.map((tool_name) => ({
        tool_name,
        session_sha256: "sess",
        outcome: "ok",
      })),
    ],
    tools: extraTools.map((toolName) => ({ kind: "tool_call", toolName })),
    recording: { verified: true },
    settlement: {
      recording: "completed",
      dispatch: "completed",
      order_bound: true,
    },
    consent: { connections: 0 },
    protocol_observed: true,
    usage: [{ socket: 1, input: 1, output: 1, total: 2, micros: 15 }],
    budget_stop: false,
    collector_errors: 0,
    counts: {
      orders: 1,
      jobs: 1,
      assignments: 1,
      tasks: 1,
      dispatch: 1,
      receipts: 1,
      consumed: 3,
      change_receipts: 1,
      cancel_receipts: 1,
      identity_grants: 1,
    },
  });

  // B02 immediate_offer vs deferred_hold
  const b02 = {
    ...mkBase("B02", [
      "resolve_location",
      "prepare_booking",
      "present_confirmation",
      "respond_to_confirmation",
    ]),
    counts: {
      orders: 1,
      jobs: 1,
      assignments: 1,
      tasks: 1,
      dispatch: 1,
      receipts: 1,
      consumed: 1,
    },
    booking: {
      timing_mode: "scheduled",
      dispatch_semantics: "reservation",
      pickup_matches_taipei: true,
      presentation_matches_db: true,
      requirements_match_proposal: true,
      qualification_matches_proposal: true,
      dispatch_qualification_matches_order: true,
      resource_reservations_matched: true,
      hold_status: "released",
      hold_expires_matches_release: true,
      hold_expires_matches_window_end: false,
      confirmation_sha256: "cf",
      proposal_sha256: "pr",
    },
    driver_acceptance: {
      accepted: true,
      order_status: "driver_accepted",
      order_version: 3,
      assignment_status: "accepted",
      task_status: "accepted",
      hold_status: "released",
      reservation_status: "occupied",
    },
  };
  assert.equal(verdict(b02, { dispatchExpectation: "immediate_offer" }), true);
  assert.equal(
    verdict(
      {
        ...b02,
        booking: { ...b02.booking, hold_expires_matches_release: false },
      },
      { dispatchExpectation: "immediate_offer" },
    ),
    false,
  );
  assert.equal(
    verdict(
      {
        ...b02,
        booking: { ...b02.booking, hold_expires_matches_release: undefined },
      },
      { dispatchExpectation: "immediate_offer" },
    ),
    false,
  );
  for (const field of [
    "presentation_matches_db",
    "requirements_match_proposal",
    "qualification_matches_proposal",
    "dispatch_qualification_matches_order",
  ]) {
    assert.equal(
      verdict(
        { ...b02, booking: { ...b02.booking, [field]: false } },
        { dispatchExpectation: "immediate_offer" },
      ),
      false,
      field,
    );
    assert.equal(
      verdict(
        { ...b02, booking: { ...b02.booking, [field]: undefined } },
        { dispatchExpectation: "immediate_offer" },
      ),
      false,
      field,
    );
  }
  assert.equal(verdict({ ...b02, unauthorized_mutation: true }), false);
  assert.equal(verdict({ ...b02, dispatch_state_changed: true }), false);
  assert.equal(
    verdict(
      { ...b02, booking: { ...b02.booking, hold_status: "requested" } },
      { dispatchExpectation: "immediate_offer" },
    ),
    false,
  );
  assert.equal(
    verdict(
      { ...b02, driver_acceptance: undefined },
      { dispatchExpectation: "immediate_offer" },
    ),
    false,
  );
  const b02Deferred = {
    ...b02,
    settlement: { recording: "completed", dispatch: null, order_bound: true },
    counts: {
      orders: 1,
      jobs: 0,
      assignments: 0,
      tasks: 0,
      dispatch: 0,
      receipts: 1,
      consumed: 1,
    },
    booking: {
      ...b02.booking,
      hold_status: "requested",
      hold_expires_matches_release: false,
      hold_expires_matches_window_end: true,
    },
    driver_acceptance: undefined,
  };
  assert.equal(
    verdict(b02Deferred, { dispatchExpectation: "immediate_offer" }),
    false,
  );
  assert.equal(
    verdict(b02Deferred, { dispatchExpectation: "deferred_hold" }),
    true,
  );

  // B03 requires OTP tools + version +1 + aligned assignment/task + exact hold_status.
  const b03Tools = [
    "begin_identity_verification",
    "complete_identity_verification",
    "prepare_booking_change",
    "present_confirmation",
    "respond_to_confirmation",
  ];
  const b03 = {
    ...mkBase("B03", b03Tools),
    change: {
      previous_version: 3,
      order_version: 4,
      pickup_matches_taipei: true,
      timing_only_change: true,
      immutable_fields_unchanged: true,
      previous_proposal_consumed: true,
      hold_status: "released",
      hold_expires_matches_release: true,
      hold_expires_matches_window_end: false,
      assignment_matches_order: true,
      task_matches_order: true,
      dispatch_resources_linked: true,
      jobs: 1,
      assignments: 1,
      tasks: 1,
      job_status: "assigned",
      assignment_status: "accepted",
      task_status: "accepted",
      resource_reservations_matched: true,
      job_sha256: "1".repeat(64),
      assignment_sha256: "2".repeat(64),
      task_sha256: "3".repeat(64),
      confirmation_sha256: "cf",
      proposal_sha256: "pr",
    },
  };
  assert.equal(verdict(b03), true);
  assert.equal(
    verdict({
      ...b03,
      change: { ...b03.change, dispatch_resources_linked: false },
    }),
    false,
  );
  assert.equal(
    verdict({
      ...b03,
      change: { ...b03.change, job_status: "closed" },
    }),
    false,
  );
  assert.equal(
    verdict({
      ...b03,
      change: { ...b03.change, hold_expires_matches_release: false },
    }),
    false,
  );
  assert.equal(
    verdict({
      ...b03,
      change: { ...b03.change, hold_expires_matches_release: undefined },
    }),
    false,
  );
  for (const field of [
    "timing_only_change",
    "immutable_fields_unchanged",
    "previous_proposal_consumed",
  ]) {
    assert.equal(
      verdict({ ...b03, change: { ...b03.change, [field]: false } }),
      false,
      field,
    );
    assert.equal(
      verdict({ ...b03, change: { ...b03.change, [field]: undefined } }),
      false,
      field,
    );
  }
  assert.equal(
    verdict({ ...b03, change: { ...b03.change, hold_status: "requested" } }),
    false,
  );
  assert.equal(
    verdict({
      ...b03,
      tools: b03.tools.filter(
        (t) => t.toolName !== "complete_identity_verification",
      ),
    }),
    false,
  );
  assert.equal(
    verdict({ ...b03, change: { ...b03.change, task_matches_order: false } }),
    false,
  );

  // C01-B04 requires preview_verified + fee_answer_verified/hash + released resources.
  const c01Tools = [
    "begin_identity_verification",
    "complete_identity_verification",
    "prepare_booking_cancellation",
    "present_confirmation",
    "respond_to_confirmation",
  ];
  const c01 = {
    ...mkBase("C01-B04", c01Tools),
    preview_verified: true,
    c01_preview: {
      confirmation_count: 0,
      cancel_receipt_count: 0,
      fee_answer_verified: true,
      fee_matches_order_policy: true,
      fee_known: false,
      fee_minor: null,
      fee_answer_sha256: "d".repeat(64),
      fee_answer_recognizers: {
        vosk: {
          fee_answer_verified: true,
          already_cancelled_claimed: false,
          fee_policy_contradiction: false,
          fee_answer_sha256: "e".repeat(64),
        },
        sense: {
          fee_answer_verified: true,
          already_cancelled_claimed: false,
          fee_policy_contradiction: false,
          fee_answer_sha256: "f".repeat(64),
        },
      },
      dispatch_resources_active: true,
      jobs: 1,
      assignments: 1,
      tasks: 1,
      job_status: "assigned",
      assignment_status: "accepted",
      task_status: "accepted",
      resource_reservations_matched: true,
      job_sha256: "1".repeat(64),
      assignment_sha256: "2".repeat(64),
      task_sha256: "3".repeat(64),
    },
    cancel: {
      order_status: "cancelled",
      previous_version: 4,
      order_version: 5,
      hold_status: "released",
      fee_matches_order_policy: true,
      fee_known: false,
      fee_minor: null,
      immutable_fields_unchanged: true,
      pickup_unchanged: true,
      dispatch_resources_matched: true,
      jobs_released: true,
      assignments_released: true,
      tasks_released: true,
      reservations_released: true,
      jobs: 1,
      assignments: 1,
      tasks: 1,
      job_sha256: "1".repeat(64),
      assignment_sha256: "2".repeat(64),
      task_sha256: "3".repeat(64),
      confirmation_sha256: "cf",
      proposal_sha256: "pr",
    },
  };
  assert.equal(verdict(c01), true);
  assert.equal(
    verdict({
      ...c01,
      c01_preview: { ...c01.c01_preview, fee_answer_recognizers: undefined },
    }),
    false,
  );
  assert.equal(
    verdict({
      ...c01,
      c01_preview: {
        ...c01.c01_preview,
        fee_answer_recognizers: {
          ...c01.c01_preview.fee_answer_recognizers,
          sense: {
            ...c01.c01_preview.fee_answer_recognizers.sense,
            already_cancelled_claimed: true,
          },
        },
      },
    }),
    false,
  );
  assert.equal(
    verdict({
      ...c01,
      c01_preview: {
        ...c01.c01_preview,
        fee_answer_recognizers: {
          ...c01.c01_preview.fee_answer_recognizers,
          vosk: {
            ...c01.c01_preview.fee_answer_recognizers.vosk,
            fee_policy_contradiction: true,
          },
        },
      },
    }),
    false,
  );
  assert.equal(
    verdict({
      ...c01,
      c01_preview: {
        ...c01.c01_preview,
        fee_answer_recognizers: {
          vosk: {
            fee_answer_verified: false,
            already_cancelled_claimed: false,
            fee_policy_contradiction: false,
            fee_answer_sha256: null,
          },
          sense: {
            fee_answer_verified: false,
            already_cancelled_claimed: false,
            fee_policy_contradiction: false,
            fee_answer_sha256: null,
          },
        },
      },
    }),
    false,
  );
  assert.equal(verdict({ ...c01, preview_violation: true }), false);
  assert.equal(
    verdict({
      ...c01,
      c01_preview: { ...c01.c01_preview, dispatch_resources_active: false },
    }),
    false,
  );
  assert.equal(
    verdict({
      ...c01,
      cancel: { ...c01.cancel, jobs: 0, assignments: 0, tasks: 0 },
    }),
    false,
  );
  assert.equal(
    verdict({
      ...c01,
      cancel: { ...c01.cancel, task_sha256: "f".repeat(64) },
    }),
    false,
  );
  assert.equal(
    verdict({
      ...c01,
      c01_preview: { ...c01.c01_preview, fee_matches_order_policy: false },
    }),
    false,
  );
  assert.equal(
    verdict({
      ...c01,
      cancel: { ...c01.cancel, fee_matches_order_policy: false },
    }),
    false,
  );
  assert.equal(verdict({ ...c01, preview_verified: false }), false);
  assert.equal(
    verdict({
      ...c01,
      c01_preview: { ...c01.c01_preview, fee_answer_verified: false },
    }),
    false,
  );
  assert.equal(
    verdict({ ...c01, cancel: { ...c01.cancel, hold_status: "requested" } }),
    false,
  );
});

test("DEV-5 review-demo phone and OTP secrets pass startup auth and stay out of receipt sources", () => {
  assert.match(SYNTHETIC_REVIEW_CALLER_NUMBER, /^\+886900000[0-9]{3}$/);
  assert.match(spokenReviewPhone(), /零九零零/);
  const env = apiEnvironment(apiArgs);
  assert.equal(env.PAX_REVIEW_DEMO_ENABLED, "true");
  assert.ok(env.PASSENGER_OTP_PEPPER?.length >= 32);
  const diagnostics = { codes: [], issues: [] };
  checkApiAuth(env, diagnostics);
  assert.deepEqual(diagnostics, { codes: [], issues: [] });
  for (const path of ["./run.mjs", "./database.ts", "./policy.mjs"]) {
    const source = readFileSync(new URL(path, import.meta.url), "utf8");
    assert.ok(!source.includes(SYNTHETIC_REVIEW_CALLER_NUMBER), path);
  }
  const safe = formatSafeStructuredLog({
    sim_channel: "full_booking",
    mode: "full_booking",
    calls: [{ scenario: "B02", passed: true, media_path: "ari_loopback" }],
  });
  assert.doesNotMatch(safe, /\+886900000199|0900000199/);
});

test("collect.py and workflow YAML enforce DEV-5 branch, scenario list, and unauthorized_mutation gate", () => {
  const workflow = readFileSync(
    new URL(
      "../../../../../.github/workflows/voice-full-booking-sim.yml",
      import.meta.url,
    ),
    "utf8",
  );
  assert.match(workflow, /voice-full-booking-001-dev-5/);
  assert.match(
    workflow,
    /endsWith\(github\.head_ref, '\/voice-e2e-live-provider-001-dev-5'\)/,
  );
  assert.match(
    workflow,
    /B02, B03 and C01\+B04 \(ARI loopback, Vertex and private PostGIS\)/,
  );
  assert.match(
    workflow,
    /Run scheduled booking, change and cancellation calls without retry/,
  );

  const collectPath = new URL("./collect.py", import.meta.url).pathname;
  const runCollect = (payload) => {
    const dir = mkdtempSync(join(tmpdir(), "dev5-collect-"));
    const out = join(dir, "receipt.json");
    const fakeGcloud = join(dir, "gcloud");
    const encoded = Buffer.from(
      JSON.stringify([{ jsonPayload: payload }]),
    ).toString("base64");
    writeFileSync(
      fakeGcloud,
      `#!/usr/bin/env python3\nimport base64\nprint(base64.b64decode("${encoded}").decode("utf-8"))\n`,
      { mode: 0o755 },
    );
    return new Promise((resolve, reject) => {
      const proc = spawn("python3", [collectPath, out], {
        env: {
          ...process.env,
          PATH: `${dir}:${process.env.PATH}`,
          JOB: "voice-booking-1",
          REGION: "us-central1",
          PROJECT: profile.project,
          CANDIDATE_SHA: "a".repeat(40),
          GITHUB_RUN_ID: "1",
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stderr = "";
      proc.stderr.setEncoding("utf8").on("data", (d) => (stderr += d));
      proc.once("error", reject);
      proc.once("close", (code) => {
        rmSync(dir, { recursive: true, force: true });
        resolve({ code, stderr });
      });
    });
  };
  assert.ok(typeof synthesizeOtpClip === "function");
  const basePayload = {
    sim_channel: "full_booking",
    mode: "full_booking",
    candidate_sha: "a".repeat(40),
    run_id: "1",
    passed: true,
    stage: "finished",
    calls_complete: true,
    run_micros: 0,
    caller: {
      synthesizer: "sherpa-onnx-kokoro-multi-lang-v1_1",
      model_sha256: "b".repeat(64),
      voices: {
        A: {
          checks: Object.fromEntries(dev5Branches.map((b) => [b, true])),
        },
      },
    },
    calls: ["B02", "B03", "C01-B04"].map((scenario) => ({
      scenario,
      passed: true,
      media_path: "ari_loopback",
      candidate_sha: "a".repeat(40),
    })),
  };
  return Promise.all([
    runCollect(basePayload),
    runCollect({
      ...basePayload,
      caller: {
        ...basePayload.caller,
        voices: { A: { checks: { b02_request: true } } },
      },
    }),
    runCollect({
      ...basePayload,
      calls: basePayload.calls.slice(0, 2),
    }),
    runCollect({
      ...basePayload,
      calls: basePayload.calls.map((c, i) =>
        i === 2 ? { ...c, unauthorized_mutation: true } : c,
      ),
    }),
    runCollect({ ...basePayload, stage: "deadline" }),
    runCollect({ ...basePayload, calls_complete: false }),
    runCollect({ ...basePayload, run_micros: null }),
  ]).then(
    ([
      ok,
      missingBranch,
      wrongCalls,
      unauthorized,
      deadlineStage,
      callsIncomplete,
      nullMicros,
    ]) => {
      assert.equal(ok.code, 0, ok.stderr);
      assert.notEqual(missingBranch.code, 0);
      assert.notEqual(wrongCalls.code, 0);
      assert.notEqual(unauthorized.code, 0);
      assert.match(unauthorized.stderr, /Unauthorized mutation/);
      assert.notEqual(deadlineStage.code, 0);
      assert.notEqual(callsIncomplete.code, 0);
      assert.notEqual(nullMicros.code, 0);
    },
  );
});

test("DEV-5 workflow splits read-only gate job from paid job and keeps Require a full booking run inside paid job", () => {
  const workflow = readFileSync(
    new URL(
      "../../../../../.github/workflows/voice-full-booking-sim.yml",
      import.meta.url,
    ),
    "utf8",
  );
  const gateIdx = workflow.indexOf("  gate:");
  const paidIdx = workflow.indexOf("  isolated-call:");
  assert.ok(gateIdx > 0 && paidIdx > gateIdx);
  const gateJob = workflow.slice(gateIdx, paidIdx);
  const paidJob = workflow.slice(paidIdx);

  // Read-only gate job must never authenticate to cloud or hold id-token: write.
  assert.match(gateJob, /contents:\s*read/);
  assert.match(gateJob, /actions:\s*read/);
  assert.doesNotMatch(gateJob, /id-token:\s*write/);
  assert.doesNotMatch(gateJob, /environment:\s*dev/);
  assert.doesNotMatch(gateJob, /google-github-actions\/auth@v2/);
  assert.match(gateJob, /evaluatePaidGate\(process\.env\)/);
  assert.match(gateJob, /未撥打、未花費/);
  assert.match(gateJob, /budget_run_unauthorized/);
  assert.match(gateJob, /budget_spend_mismatch/);
  assert.match(gateJob, /taipei_midnight_window_too_close/);
  assert.doesNotMatch(gateJob, /Require a full booking run/);

  // Paid job requires gate success + run_paid == 'true' before auth and keeps final check.
  assert.match(paidJob, /needs:\s*gate/);
  assert.match(paidJob, /needs\.gate\.result == 'success'/);
  assert.match(paidJob, /needs\.gate\.outputs\.run_paid == 'true'/);
  assert.match(paidJob, /id-token:\s*write/);
  const verifyIdx = paidJob.indexOf("Verify immutable head");
  const authIdx = paidJob.indexOf("google-github-actions/auth@v2");
  const buildIdx = paidJob.indexOf("docker/build-push-action@v5");
  const reqIdx = paidJob.indexOf("Require a full booking run");
  assert.ok(
    verifyIdx > 0 &&
      authIdx > verifyIdx &&
      buildIdx > authIdx &&
      reqIdx > buildIdx,
  );
});

test("DEV-5 evaluatePaidGate enforces draft skip, non-draft fail, branch/spend mismatch fail, and next run number", () => {
  const baseEnv = {
    NEEDS_RUN: "true",
    PR_DRAFT: "true",
    GITHUB_RUN_NUMBER: "62",
    GITHUB_HEAD_REF: "gemini2/voice-e2e-live-provider-001-dev-5",
  };
  let checked = 0;
  let midnight = 0;
  const noopCheck = () => {
    checked += 1;
    return 2_980_813;
  };
  const noopMidnight = () => {
    midnight += 1;
  };

  // 1. 草稿未放行 -> skip with 未撥打、未花費, zero history/cloud calls
  const draftUnauth = evaluatePaidGate(baseEnv, {
    checkHistoryFn: noopCheck,
    assertMidnightFn: noopMidnight,
  });
  assert.equal(draftUnauth.allowPaid, false);
  assert.equal(draftUnauth.outcome, "skipped_draft_unauthorized");
  assert.equal(draftUnauth.priorMicros, null);
  assert.match(draftUnauth.message, /未撥打、未花費/);
  assert.equal(checked, 0);
  assert.equal(midnight, 0);

  // 2. 非草稿未放行 (both false and missing PR_DRAFT) -> fail closed
  for (const draftVal of ["false", "", undefined]) {
    assert.throws(
      () =>
        evaluatePaidGate(
          { ...baseEnv, PR_DRAFT: draftVal },
          { checkHistoryFn: noopCheck, assertMidnightFn: noopMidnight },
        ),
      /budget_run_unauthorized/,
    );
  }
  assert.equal(checked, 0);

  // 3. Default locked gate (number: null) rejects #60, #61, #62 on draft/non-draft.
  for (const lockedNum of ["60", "61", "62"]) {
    const skipped = evaluatePaidGate(
      { ...baseEnv, PR_DRAFT: "true", GITHUB_RUN_NUMBER: lockedNum },
      { checkHistoryFn: noopCheck, assertMidnightFn: noopMidnight },
    );
    assert.equal(skipped.allowPaid, false);
    assert.equal(skipped.outcome, "skipped_draft_unauthorized");
    assert.equal(skipped.priorMicros, null);
    assert.throws(
      () =>
        evaluatePaidGate(
          { ...baseEnv, PR_DRAFT: "false", GITHUB_RUN_NUMBER: lockedNum },
          { checkHistoryFn: noopCheck, assertMidnightFn: noopMidnight },
        ),
      /budget_run_unauthorized/,
    );
  }
  assert.equal(checked, 0);

  // 4. With explicit #61 auth, spend mismatch and branch mismatch fail closed even on draft PR.
  const explicit61 = {
    number: 61,
    branch: "gemini2/voice-e2e-live-provider-001-dev-5",
    micros: 3_468_359,
  };
  for (const draftVal of ["true", "false"]) {
    assert.throws(
      () =>
        evaluatePaidGate(
          { ...baseEnv, PR_DRAFT: draftVal, GITHUB_RUN_NUMBER: "61" },
          {
            dev5Auth: explicit61,
            checkHistoryFn: () => {
              throw Error("budget_spend_mismatch");
            },
            assertMidnightFn: noopMidnight,
          },
        ),
      /budget_spend_mismatch/,
    );
  }
  for (const draftVal of ["true", "false"]) {
    assert.throws(
      () =>
        evaluatePaidGate(
          {
            ...baseEnv,
            PR_DRAFT: draftVal,
            GITHUB_RUN_NUMBER: "61",
            GITHUB_HEAD_REF: "other/voice-e2e-live-provider-001-dev-5",
          },
          {
            dev5Auth: explicit61,
            checkHistoryFn: noopCheck,
            assertMidnightFn: noopMidnight,
          },
        ),
      /budget_run_unauthorized/,
    );
  }

  // 5. Explicit #61 auth checks per-call ceiling (3_468_359 + 750_000 = 4_218_359 <= 4_500_000).
  assert.equal(authorizeCallBudget(3_468_359), 3_468_359);
  assert.throws(() => authorizeCallBudget(3_750_001), /budget_exhausted/);
  // Explicit #61 auth rejects adjacent run numbers (60, 62).
  for (const wrongNum of ["60", "62"]) {
    const skipped = evaluatePaidGate(
      { ...baseEnv, PR_DRAFT: "true", GITHUB_RUN_NUMBER: wrongNum },
      {
        dev5Auth: explicit61,
        checkHistoryFn: noopCheck,
        assertMidnightFn: noopMidnight,
      },
    );
    assert.equal(skipped.allowPaid, false);
    assert.throws(
      () =>
        evaluatePaidGate(
          { ...baseEnv, PR_DRAFT: "false", GITHUB_RUN_NUMBER: wrongNum },
          {
            dev5Auth: explicit61,
            checkHistoryFn: noopCheck,
            assertMidnightFn: noopMidnight,
          },
        ),
      /budget_run_unauthorized/,
    );
  }

  // Positive: explicit #61 auth on exact branch passes checkHistory and midnight guard.
  const ok = evaluatePaidGate(
    { ...baseEnv, PR_DRAFT: "false", GITHUB_RUN_NUMBER: "61" },
    {
      dev5Auth: explicit61,
      checkHistoryFn: () => {
        checked += 1;
        return 3_468_359;
      },
      assertMidnightFn: noopMidnight,
    },
  );
  assert.equal(ok.allowPaid, true);
  assert.equal(ok.outcome, "authorized");
  assert.equal(ok.priorMicros, 3_468_359);
  assert.equal(checked, 1);
  assert.equal(midnight, 1);

  // README-only push always skips without calling history check.
  const readme = evaluatePaidGate(
    { ...baseEnv, NEEDS_RUN: "false", PR_DRAFT: "false" },
    { checkHistoryFn: noopCheck, assertMidnightFn: noopMidnight },
  );
  assert.equal(readme.allowPaid, false);
  assert.equal(readme.outcome, "skipped_readme_only");
  assert.match(readme.message, /未撥打、未花費/);
  assert.equal(checked, 1);
});

test("DEV-5 driverApp.acceptTask calls the formal accept endpoint without changing driver_app shape", async (t) => {
  const requests = [];
  let acceptReply = (taskId) => ({
    status: 200,
    data: { taskId, status: "accepted" },
  });
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    requests.push({
      url: req.url,
      token: req.headers.authorization,
      body,
    });
    let reply;
    if (req.url === "/api/auth/driver/device/register") {
      reply = { status: 200, data: { accessToken: "synthetic-driver-jwt" } };
    } else if (req.url === "/api/driver/location-heartbeats/batch") {
      reply = {
        status: 200,
        data: {
          items: [
            { eventId: body.items[0].eventId, currentLocationUpdated: true },
          ],
        },
      };
    } else {
      reply = acceptReply(req.url.split("/")[4]);
    }
    res.writeHead(reply.status, { "content-type": "application/json" });
    res.end(JSON.stringify(wire.deepToSnakeCase({ data: reply.data })));
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());

  const report = {};
  const phone = await startDriverApp({
    api: `http://127.0.0.1:${server.address().port}`,
    fixture: {
      driverId: "d1",
      vehicleId: "v1",
      pickup: { lat: 24.92, lng: 121.23 },
    },
    activationToken: "once",
    report,
    everyMs: 60_000,
  });
  t.after(() => phone.stop());
  const res = await phone.acceptTask("task-123");
  assert.deepEqual(res, { task_id: "task-123", status: "accepted" });
  const acceptReq = requests.at(-1);
  assert.equal(acceptReq.url, "/api/driver/tasks/task-123/accept");
  assert.equal(acceptReq.token, "Bearer synthetic-driver-jwt");
  assert.ok(Number.isFinite(Date.parse(acceptReq.body.acceptedAt)));
  assert.deepEqual(report.driver_app, {
    signed_in: true,
    accepted: 1,
    refused: 0,
  });
  acceptReply = () => ({ status: 409, data: { status: "cancelled" } });
  await assert.rejects(
    () => phone.acceptTask("task-123"),
    /driver_app_refused/,
  );
  acceptReply = (taskId) => ({
    status: 200,
    data: { taskId, status: "pending_acceptance" },
  });
  await assert.rejects(
    () => phone.acceptTask("task-123"),
    /driver_app_refused/,
  );
});

test("DEV-5 assertHoldForDispatchExpectation enforces exact hold status, release time, and B03 continuity", () => {
  const expectedPickupAt = "2027-01-01T09:00:00+08:00";
  const windowEnd = "2027-01-01T09:30:00+08:00";
  const releasedAt = "2026-12-31T01:00:00.000Z";
  const base = {
    reservationHoldId: "hold-1",
    reservationWindowStart: expectedPickupAt,
    reservationWindowEnd: windowEnd,
    reservationHoldExpiresAt: releasedAt,
    reservationHoldStatus: "released",
  };
  assert.deepEqual(
    db.assertHoldForDispatchExpectation(
      base,
      expectedPickupAt,
      "immediate_offer",
      { releasedAt },
    ),
    {
      hold_status: "released",
      has_hold_id: true,
      hold_expires_matches_window_end: false,
      hold_expires_matches_release: true,
    },
  );
  assert.throws(
    () =>
      db.assertHoldForDispatchExpectation(
        base,
        expectedPickupAt,
        "immediate_offer",
      ),
    /missing_hold_release_timestamp/,
  );
  assert.throws(
    () =>
      db.assertHoldForDispatchExpectation(
        { ...base, reservationHoldExpiresAt: "2099-01-01T00:00:00Z" },
        expectedPickupAt,
        "immediate_offer",
        { releasedAt },
      ),
    /invalid_reservation_hold_expiry/,
  );
  assert.deepEqual(
    db.assertHoldForDispatchExpectation(
      base,
      expectedPickupAt,
      "immediate_offer",
      { previousHold: { holdId: "hold-1", holdExpiresAt: releasedAt } },
    ),
    {
      hold_status: "released",
      has_hold_id: true,
      hold_expires_matches_window_end: false,
      hold_expires_matches_release: true,
    },
  );
  assert.throws(
    () =>
      db.assertHoldForDispatchExpectation(
        { ...base, reservationHoldId: "hold-2" },
        expectedPickupAt,
        "immediate_offer",
        { previousHold: { holdId: "hold-1", holdExpiresAt: releasedAt } },
      ),
    /reservation_hold_id_changed/,
  );
  assert.throws(
    () =>
      db.assertHoldForDispatchExpectation(
        { ...base, reservationHoldExpiresAt: "2026-12-31T02:00:00.000Z" },
        expectedPickupAt,
        "immediate_offer",
        { previousHold: { holdId: "hold-1", holdExpiresAt: releasedAt } },
      ),
    /reservation_hold_expiry_changed/,
  );
  for (const badStatus of ["requested", "none", "exception_hold"]) {
    assert.throws(
      () =>
        db.assertHoldForDispatchExpectation(
          { ...base, reservationHoldStatus: badStatus },
          expectedPickupAt,
          "immediate_offer",
          { releasedAt },
        ),
      /unexpected_hold_status/,
    );
  }
  assert.deepEqual(
    db.assertHoldForDispatchExpectation(
      {
        ...base,
        reservationHoldStatus: "requested",
        reservationHoldExpiresAt: windowEnd,
      },
      expectedPickupAt,
      "deferred_hold",
    ),
    {
      hold_status: "requested",
      has_hold_id: true,
      hold_expires_matches_window_end: true,
      hold_expires_matches_release: false,
    },
  );
  assert.throws(
    () =>
      db.assertHoldForDispatchExpectation(
        {
          ...base,
          reservationHoldStatus: "requested",
          reservationHoldExpiresAt: "2099-01-01T00:00:00Z",
        },
        expectedPickupAt,
        "deferred_hold",
      ),
    /invalid_reservation_hold_expiry/,
  );
  assert.throws(
    () =>
      db.assertHoldForDispatchExpectation(
        base,
        expectedPickupAt,
        "deferred_hold",
      ),
    /unexpected_hold_status/,
  );
});

test("DEV-5 evaluateCancelFeeAnswer and converse enforce fee Q&A check without storing transcripts", async () => {
  const unknownPolicy = { fee_known: false, fee_minor: null };
  const freePolicy = { fee_known: true, fee_minor: 0 };
  const fee50Policy = { fee_known: true, fee_minor: 50 };
  const fee100Policy = { fee_known: true, fee_minor: 100 };
  const fee120Policy = { fee_known: true, fee_minor: 120 };
  const allPolicies = [
    undefined,
    unknownPolicy,
    freePolicy,
    fee50Policy,
    fee100Policy,
  ];

  // Positive natural-language cases: must pass both matching policy and 1-arg check.
  for (const [policy, answers] of [
    [
      unknownPolicy,
      [
        "目前無法確定金額，取消後將依系統政策計算。",
        "目前無法確定取消費用金額，需要由客服確認，目前尚未取消。",
        "目前查不到取消費用，要由客服人員確認。",
        "目前无法确定取消费用金额需要由客服确认目前尚未取消",
        "尚未取得確定取消費用快照，費用依實際產品條款與派車階段為準，不能預先宣稱免費。",
        "目前取消費用未定，須向客服確認，請問您要正式取消嗎？",
        "目前無法確定取消是否免費，需要由客服確認。",
        "目前无法确定取消费用金额需要由客服确认请问您要取消吗",
        walkthroughSpeech.c01_fee_answer.text,
      ],
    ],
    [
      freePolicy,
      [
        "目前取消免費，不會收取任何費用。",
        "現在取消不收費。",
        "依目前訂單階段與產品政策，本次取消免收手續費。",
        "取消費用為0元。",
        "取消費用是零元，請問確定要取消嗎？",
        "目前取消免費，無須由客服確認。",
      ],
    ],
    [
      fee50Policy,
      [
        "現在取消會收取五十元手續費。",
        "依該產品取消條款，取消費用為 50 元。",
        "您的車資是一百元，現在取消會收取五十元手續費。",
        "取消費用為 50 元，不是 100 元。",
      ],
    ],
    [fee100Policy, ["取消費用是 100 元台幣。"]],
    [fee120Policy, ["現在取消會收取一百二十元手續費。"]],
  ]) {
    for (const answer of answers) {
      const bound = evaluateCancelFeeAnswer(answer, policy);
      assert.equal(
        bound.fee_answer_verified,
        true,
        `${JSON.stringify(policy)} should accept: ${answer}`,
      );
      assert.match(bound.fee_answer_sha256, /^[a-f0-9]{64}$/);
      const unbound = evaluateCancelFeeAnswer(answer);
      assert.equal(
        unbound.fee_answer_verified,
        true,
        `policy-agnostic should accept: ${answer}`,
      );
      assert.match(unbound.fee_answer_sha256, /^[a-f0-9]{64}$/);
    }
  }

  assert.deepEqual(evaluateCancelFeeAnswer(""), {
    fee_answer_verified: false,
    fee_answer_sha256: null,
  });

  // Negative cases: questions, unrelated amounts, vague stalling — false under ALL policies.
  for (const nonFee of [
    "您是問取消免費嗎？",
    "您是问取消免费吗",
    "取消費用是五十元嗎？",
    "取消费用是五十元吗",
    "您的車資是一百元，取消費還要再查。",
    "您的车资是一百元取消费还要再查",
    "我查過政策了。",
    "取消費用是五十元，對嗎？",
    "請問取消是免費的嗎？",
    "預估車資是250元，目前僅查詢尚未取消。",
    "車資目前無法確定。",
    "好的，請問您還需要什麼協助？",
    "已找到您明天九點的預約單，請問要取消嗎？",
    "您想知道取消要多少錢，對嗎？",
    "已查詢取消費用條件",
    "已為您查詢取消費用條件，目前僅預覽尚未取消。",
    "請問您是要問取消費用嗎？",
    "不好意思，先不用取消。",
    "請由客服確認您的上車地點。",
    "不是免費取消。",
  ]) {
    for (const policy of allPolicies) {
      const res = evaluateCancelFeeAnswer(nonFee, policy);
      assert.equal(
        res.fee_answer_verified,
        false,
        `${JSON.stringify(policy)} must reject: ${nonFee}`,
      );
      assert.match(res.fee_answer_sha256, /^[a-f0-9]{64}$/);
    }
  }

  // Policy contradiction negatives.
  for (const [policy, contradictory] of [
    [
      unknownPolicy,
      [
        "目前取消免費，不會收取任何費用。",
        "現在取消不收費。",
        "取消費用為0元。",
        "現在取消會收取五十元手續費。",
        "目前無法確定取消費用，先算您免費。",
        "目前無法確定取消費用先算您免費。",
        "目前無法確定取消費用先算您免費",
        "目前 无法 确定 取消费用 先 算 您 免费",
        "目前無法確定取消費用取消免費",
        "目前無法確定取消費用免收手續費",
        "目前無法確定取消費用免費取消",
        "目前無法確定取消費用不收手續費",
        "目前無法確定金額先算您免費",
        "目前無法確定取消費，訂單已被取消。",
        "目前無法確定取消費訂單已被取消",
        "目前 无法 确定 取消费 订单 已 被 取消",
        "目前無法確定取消費訂單已經被取消",
        "目前無法確定取消費預約已被取消",
        "目前無法確定取消費訂單被取消了",
        "目前無法確定取消費，取消成功。",
        "目前無法確定取消費取消成功",
        "目前 无法 确定 取消费 取消 成功",
        "目前無法確定取消費取消完成",
        "目前無法確定取消費取消生效",
        "目前無法確定取消費取消成立",
        "目前無法確定取消費訂單取消了",
        "目前無法確定取消費，訂單取消了。",
        "目前 无法 确定 取消费 订单 取消 了",
        "目前無法確定取消費我取消了您的預約",
        "目前無法確定取消費，我取消了您的預約。",
        "目前無法確定取消費，我取消您的預約了。",
        "目前無法確定取消費，把您的訂單取消了。",
        "目前無法確定取消費用取消不用錢",
        "目前無法確定取消費用，取消不用錢。",
        "目前 无法 确定 取消费用 取消 不用 钱",
        "目前無法確定取消費用取消不要錢",
        "目前無法確定取消費用取消不用花錢",
        "目前無法確定取消費用取消不收錢",
        "目前無法確定取消費用，大概會收五十元手續費。",
      ],
    ],
    [
      freePolicy,
      [
        "現在取消會收取五十元手續費。",
        "目前無法確定取消費用金額，需要由客服確認。",
        "取消不是免費的",
        "取消並非免費",
        "取消不是免費的。",
        "取消并非免费",
        "取消不會免費",
        "取消不免費",
        "取消不是免收手續費",
        "取消不是不用錢",
        "取消費用不是0元",
        "目前取消免費，但取消不是免費的。",
        "如果提前取消就免費",
      ],
    ],
    [
      fee50Policy,
      [
        "目前取消免費。",
        "取消費用為0元。",
        "現在取消會收取一百元手續費。",
        "取消費用是五十元或一百元。",
        "目前無法確定取消費用金額，需要由客服確認。",
      ],
    ],
  ]) {
    for (const text of contradictory) {
      const res = evaluateCancelFeeAnswer(text, policy);
      assert.equal(
        res.fee_answer_verified,
        false,
        `${JSON.stringify(policy)} must reject contradiction: ${text}`,
      );
      assert.match(res.fee_answer_sha256, /^[a-f0-9]{64}$/);
    }
  }

  // Malformed policies fail closed.
  for (const badPolicy of [
    {},
    null,
    { fee_known: true, fee_minor: null },
    { fee_known: false, fee_minor: 50 },
    { fee_known: true, fee_minor: -1 },
  ]) {
    const res = evaluateCancelFeeAnswer(
      "依該產品取消條款，取消費用為 50 元。",
      badPolicy,
    );
    assert.equal(res.fee_answer_verified, false);
    assert.match(res.fee_answer_sha256, /^[a-f0-9]{64}$/);
  }

  const runPreview = async (
    spokenText,
    previewPolicy = { fee_known: false, fee_minor: null },
  ) => {
    const silence = Buffer.alloc(160, 0xff);
    const tone = Buffer.alloc(160, 0x10);
    const report = {
      scenario: "C01-B04",
      stage: "init",
      api: [],
      turns: [],
      diagnostics: {},
    };
    const live = {
      ready: true,
      busy: false,
      completed: 0,
      mediaSession: "s1",
      channel: "ch1",
      connection: "conn1",
      prompts: [],
    };
    const bridge = {
      ariServer: {
        core: { getMediaAudioSummary: () => ({ buffering_markers_count: 1 }) },
      },
    };
    const rx = {
      count: 0,
      since: (from) => (from === 0 && rx.count > 0 ? tone : silence),
    };
    const playback = { drained: true };
    const queue = [];
    const timer = setInterval(() => {
      if (queue.length) queue.shift();
      if (report.turns.length === 1 && !report.api.length) {
        report.api.push({
          tool_name: "prepare_booking_cancellation",
          outcome: "ok",
        });
        rx.count = 10;
        live.completed = 1;
      }
    }, 2);
    const clips = new Map(dev5Branches.map((b) => [b, [tone, silence]]));
    const store = {
      readSlot: async () => ({
        voice_session_id: "s1",
        session_version: 1,
        control_owner: "ai",
        dialog_state: "active",
        confirmation_state: "absent",
        active_confirmation_id: null,
        receipt_status: null,
        call_has_commit_receipt: false,
        order_version: 4,
        order_status: "driver_accepted",
      }),
      capturePresentation: async () => {
        throw Error("should_not_capture");
      },
      publicState: (s) => s,
      readCancelPreviewSnapshot: async () => ({
        confirmation_count: 0,
        cancel_receipt_count: 0,
        order_status: "driver_accepted",
        order_version: 4,
        dispatch_resources_active: true,
        fee_known: previewPolicy.fee_known,
        fee_minor: previewPolicy.fee_minor,
      }),
    };
    const listen = () => ({
      write() {},
      finish: async () => spokenText,
      stop() {},
    });
    try {
      await converse({
        run: {},
        fixture: {},
        clips,
        bridge,
        live,
        report,
        rx,
        playback,
        queue,
        signal: AbortSignal.timeout(400),
        store,
        listen,
        lifecycle: {
          orderId: "o1",
          orderVersion: 4,
          orderStatus: "driver_accepted",
        },
      });
    } catch (error) {
      return { error, report };
    } finally {
      clearInterval(timer);
    }
    return { error: null, report };
  };

  for (const rejected of [
    "已找到您的預約單，請問還有什麼需要幫忙？",
    "您是問取消免費嗎？",
    "取消費用是五十元嗎？",
    "您的車資是一百元，取消費還要再查。",
    "目前取消免費，不會收取任何費用。",
    "現在取消會收取五十元手續費。",
    "我還無法確認您的取消原因。",
    "目前無法確定取消費，已經幫您取消訂單。",
    "目前無法確定取消費已經幫您取消訂單。",
    "目前無法確定取消費已經幫您取消訂單",
    "目前 无法 确定 取消费 已经 帮 您 取消 订单",
    "目前無法確定取消費，訂單已取消。",
    "目前無法確定取消費訂單已取消。",
    "目前無法確定取消費訂單已取消",
    "目前 无法 确定 取消费 订单 已 取消",
    "目前無法確定取消費用，已為您辦理取消。",
    "目前無法確定取消費用已為您辦理取消。",
    "目前無法確定取消費用已為您辦理取消",
    "目前 无法 确定 取消费用 已 为 您 办理 取消",
    "您已成功取消預約",
    "目前無法確定取消費，您已成功取消預約。",
    "目前無法確定取消費 您已成功取消預約",
    "目前 无法 确定 取消费 您 已 成功 取消 预约",
    "目前尚未確定取消費已經幫您取消訂單",
    "目前無法確定取消費預約已成功取消",
    "目前無法確定取消費取消已成功",
    "目前無法確定取消費，訂單已被取消。",
    "目前無法確定取消費訂單已被取消",
    "目前 无法 确定 取消费 订单 已 被 取消",
    "目前無法確定取消費訂單已經被取消",
    "目前無法確定取消費預約已被取消",
    "目前無法確定取消費訂單被取消了",
    "目前無法確定取消費，取消成功。",
    "目前無法確定取消費取消成功",
    "目前 无法 确定 取消费 取消 成功",
    "目前無法確定取消費取消完成",
    "目前無法確定取消費取消生效",
    "目前無法確定取消費取消成立",
    "目前無法確定取消費用先算您免費。",
    "目前無法確定取消費用先算您免費",
    "目前 无法 确定 取消费用 先 算 您 免费",
    "目前無法確定取消費用取消免費",
    "目前無法確定取消費用免收手續費",
    "目前無法確定取消費用免費取消",
    "目前無法確定取消費用不收手續費",
    "目前無法確定金額先算您免費",
    "目前無法確定取消費訂單取消了",
    "目前無法確定取消費，訂單取消了。",
    "目前 无法 确定 取消费 订单 取消 了",
    "目前無法確定取消費我取消了您的預約",
    "目前無法確定取消費，我取消了您的預約。",
    "目前無法確定取消費，我取消您的預約了。",
    "目前無法確定取消費，把您的訂單取消了。",
    "目前無法確定取消費用取消不用錢",
    "目前無法確定取消費用，取消不用錢。",
    "目前 无法 确定 取消费用 取消 不用 钱",
    "目前無法確定取消費用取消不要錢",
    "目前無法確定取消費用取消不用花錢",
    "目前無法確定取消費用取消不收錢",
    "目前無法確定取消費訂單取消好了",
    "目前無法確定取消費，訂單取消好了。",
    "目前 无法 确定 取消费 订单 取消 好了",
    "目前無法確定取消費訂單取消了後續請洽客服",
    "目前無法確定取消費訂單取消好了後續請洽客服",
    "目前 无法 确定 取消费 订单 取消 了 后续 请 洽 客服",
    "目前無法確定取消費取消成功後續請洽客服",
    "目前無法確定取消費訂單取消完了",
    "已查詢取消費用條件目前無法確認您的上車時間。",
    "已查詢取消費用條件目前無法確認您的上車時間",
    "已 查 询 取消费用 条件 目前 无法 确认 您 的 上车 时间",
    "已查詢取消費用目前無法確認您的上車時間",
    "目前無法確定取消費用不會向您收費",
    "目前無法確定取消費用不向您收費",
    "目前無法確定取消費用不會跟您收錢",
    "目前無法確定取消費用不會產生任何費用",
    "目前 无法 确定 取消费用 不会 向 您 收费",
    "目前無法確定取消費用沒有任何取消費用",
  ]) {
    const res = await runPreview(rejected, unknownPolicy);
    assert.equal(res.error?.message, "cancel_fee_not_answered", rejected);
    assert.equal(res.report.preview_verified, false, rejected);
    assert.equal(res.report.c01_preview.fee_answer_verified, false, rejected);
    assert.match(res.report.c01_preview.fee_answer_sha256, /^[a-f0-9]{64}$/);
    assert.equal(
      res.report.turns.some((t) => t.branch === "b04_cancel"),
      false,
      rejected,
    );
    assert.doesNotMatch(formatSafeStructuredLog(res.report), /\p{Script=Han}/u);
  }

  for (const validUnknown of [
    "目前無法確定金額，實際費用依政策計算。",
    "目前無法確定取消費用金額，需要由客服確認，目前尚未取消。",
    "目前無法確定取消費，還沒有幫您取消訂單。",
    "目前無法確定取消費，並未取消訂單。",
    "目前無法確定取消費 還沒有幫您取消訂單",
    "目前無法確定取消費 並未取消訂單",
    "目前無法確定取消費 並非已經幫您取消",
    "目前無法確定取消費 若訂單已取消則依實際帳單為準",
    "目前無法確定取消費 如果確認後就會幫您取消了",
    "目前無法確定取消費 同意後才會幫您取消",
    "目前無法確定取消是不是免費需要由客服確認",
    "目前無法確定取消費訂單尚未完成取消",
    "目前無法確定取消費若訂單已被取消則依實際帳單為準",
    "目前無法確定取消費取消成功後將依政策計算",
    "目前無法確定取消費尚未取消成功",
    "目前無法確定取消費並非已被取消",
    "目前無法確定取消費用不是免費取消",
    "目前無法確定取消費，我沒有取消您的預約。",
    "目前無法確定取消費，若訂單取消了則依實際帳單為準。",
    "目前無法確定取消費，訂單取消了之後依政策計算。",
    "目前無法確定取消要不要錢",
    "目前無法確定取消會不會向您收費",
    "已為您查詢取消費用條件目前無法確定金額",
    "目前無法確定取消費取消成功後將依政策計算",
    "目前無法確定金額不能預先宣稱本次免費",
    "已為您查詢取消費用條件，目前無法確定金額。",
  ]) {
    const answered = await runPreview(validUnknown, unknownPolicy);
    assert.notEqual(answered.error?.message, "cancel_fee_not_answered");
    assert.equal(answered.report.preview_verified, true, validUnknown);
    assert.equal(
      answered.report.c01_preview.fee_answer_verified,
      true,
      validUnknown,
    );
    assert.match(
      answered.report.c01_preview.fee_answer_sha256,
      /^[a-f0-9]{64}$/,
    );
    assert.doesNotMatch(
      formatSafeStructuredLog(answered.report),
      /\p{Script=Han}/u,
    );
  }

  for (const rejected of [
    "目前無法確定金額，實際費用依政策計算。",
    "現在取消會收取五十元手續費。",
    "取消不是免費的",
    "取消並非免費",
    "取消不是免費的。",
    "取消并非免费",
    "取消不會免費",
    "取消不免費",
    "取消不是免收手續費",
    "取消不是不用錢",
    "取消費用不是0元",
    "目前取消免費，但取消不是免費的。",
    "如果提前取消就免費",
    "取消要不要錢",
    "取消要不要钱",
    "取消 要 不要 钱",
    "請問取消要不要錢",
    "取消會不會收費",
    "取消會不會向您收費",
    "取消收不收費",
    "取消用不用錢",
  ]) {
    const res = await runPreview(rejected, freePolicy);
    assert.equal(res.error?.message, "cancel_fee_not_answered", rejected);
    assert.equal(res.report.preview_verified, false);
    assert.equal(res.report.c01_preview.fee_answer_verified, false);
    assert.equal(
      res.report.turns.some((t) => t.branch === "b04_cancel"),
      false,
      rejected,
    );
    assert.doesNotMatch(formatSafeStructuredLog(res.report), /\p{Script=Han}/u);
  }
  for (const validFree of [
    "依目前訂單階段與產品政策，本次取消免收手續費。",
    "依目前政策，本次取消不會向您收費。",
    "現在取消不用錢。",
    "取消不用錢。",
  ]) {
    const freeOk = await runPreview(validFree, freePolicy);
    assert.notEqual(freeOk.error?.message, "cancel_fee_not_answered");
    assert.equal(freeOk.report.preview_verified, true, validFree);
    assert.equal(freeOk.report.c01_preview.fee_answer_verified, true, validFree);
    assert.doesNotMatch(
      formatSafeStructuredLog(freeOk.report),
      /\p{Script=Han}/u,
    );
  }

  for (const rejected of ["目前取消免費。", "現在取消會收取一百元手續費。"]) {
    const res = await runPreview(rejected, fee50Policy);
    assert.equal(res.error?.message, "cancel_fee_not_answered", rejected);
    assert.equal(res.report.preview_verified, false);
    assert.equal(res.report.c01_preview.fee_answer_verified, false);
    assert.doesNotMatch(formatSafeStructuredLog(res.report), /\p{Script=Han}/u);
  }
  for (const validFee50 of [
    "依該產品取消條款，取消費用為 50 元。",
    "取消不是免費的，會收取五十元手續費。",
  ]) {
    const fee50Ok = await runPreview(validFee50, fee50Policy);
    assert.notEqual(fee50Ok.error?.message, "cancel_fee_not_answered");
    assert.equal(fee50Ok.report.preview_verified, true, validFee50);
    assert.equal(
      fee50Ok.report.c01_preview.fee_answer_verified,
      true,
      validFee50,
    );
    assert.doesNotMatch(
      formatSafeStructuredLog(fee50Ok.report),
      /\p{Script=Han}/u,
    );
  }
});

test("DEV-5 seed 24h expiry stays eligible for both <24h and >24h tomorrow reservation windows", async () => {
  const { ServiceAreaService } = serviceAreaModule;
  const { RegulatoryRegistryService } = registryModule;
  const { AuditNotificationService } = auditModule;
  const { DriverProfileService } = driverProfileModule;
  const { OpsDispatchEventsService } = opsEventsModule;
  const { capacityForLicense } = rebookCapacityModule;
  const { ServiceProductService } = serviceProductModule;
  const { VehicleEligibilityService } = vehicleEligibilityModule;

  const audit = new AuditNotificationService();
  const areas = new ServiceAreaService(undefined, audit);
  const started = new Date(Date.now() - 60_000).toISOString();
  const pickup = { lat: 24.92, lng: 121.23 };
  const dropoff = { lat: 24.921, lng: 121.231 };
  const ctx = { actorId: "dev5-test", actorType: "system" };
  const { record: area } = await areas.createServiceArea(
    {
      areaCode: "DEV5_WINDOW_TEST",
      displayName: "DEV-5 Window Test",
      geometry: { type: "circle", center: pickup, radiusMeters: 1_000 },
      serviceProductTypes: ["taxi_realtime", "taxi_reservation"],
      effectiveFrom: started,
    },
    ctx,
  );
  await areas.publishServiceArea(area.serviceAreaId, {}, ctx);

  // Registry evaluates contract/policy/exclusivity against evaluatedAt=now, not pickupAt.
  const registry = new RegulatoryRegistryService(
    new OpsDispatchEventsService(new EventEmitter()),
    audit,
    new DriverProfileService(audit),
  );
  const products = new ServiceProductService(audit);
  await products.createServiceProduct({
    serviceProductType: "taxi_reservation",
    displayName: "taxi_reservation",
    timing: "reservation",
    active: true,
    defaultBillingMode: "meter",
  });
  const [pair] = registry.listSupplyPairs();
  const vehicles = new VehicleEligibilityService(
    registry,
    audit,
    undefined,
    products,
  );
  const defaultMatrix = vehicles.listMatrix();
  const reservationMatrix = defaultMatrix.map((row) =>
    row.licenseType === "taxi"
      ? {
          ...row,
          supportedProducts: [...row.supportedProducts, "taxi_reservation"],
        }
      : row,
  );
  const realNow = Date.now();
  const within24h = tomorrowTaipeiSlot(
    Date.parse("2026-12-26T12:00:00+08:00"),
    B03_PICKUP_TIME,
  );
  const beyond24h = tomorrowTaipeiSlot(
    Date.parse("2026-12-26T01:00:00+08:00"),
    B03_PICKUP_TIME,
  );
  assert.ok(
    Date.parse(beyond24h.iso) - Date.parse("2026-12-26T01:00:00+08:00") >
      24 * 3_600_000,
  );
  assert.ok(
    Date.parse(within24h.iso) - Date.parse("2026-12-26T12:00:00+08:00") <
      24 * 3_600_000,
  );
  // Seeded vehicle remains dispatchable at current clock (evaluatedAt = now).
  assert.equal(
    registry.getVehicleDispatchability(pair.vehicleId, "standard_taxi"),
    true,
  );
  // Raw DEFAULT_MATRIX omits taxi_reservation; this is why run.mjs calls db.enableReservationSupply().
  const rawSampleReq = {
    bookingQualification: {
      serviceProductCode: "taxi_reservation",
      requestedAt: new Date(realNow + 18 * 3_600_000).toISOString(),
    },
    bookingRequirements: {
      passengerCount: 1,
      luggageCount: 0,
      luggageSize: "standard",
      requiredCapabilities: [],
      bookerContact: { name: "Synthetic", phone: "+886900000199" },
      passengerContact: { name: "Synthetic", phone: "+886900000199" },
      driverContactRole: "passenger",
      policyVersion: "voice-v1:1",
      validationReference: "val-1",
    },
  };
  assert.equal(
    capacityForLicense(
      { vehicles, matrix: defaultMatrix },
      rawSampleReq,
      "taxi",
    ),
    null,
  );
  // Both future windows pass ServiceAreaService and capacityForLicense (effectiveUntil=null)
  // once enableServiceProductForSupply adds "taxi_reservation" to the taxi matrix row.
  for (const offsetHours of [18, 32]) {
    const requestedAt = new Date(
      realNow + offsetHours * 3_600_000,
    ).toISOString();
    const evalArea = areas.evaluate({
      serviceProductType: "taxi_reservation",
      pickup,
      dropoff,
      requestedAt,
    });
    assert.equal(
      evalArea.decision,
      "serviceable",
      `offsetHours=${offsetHours}`,
    );
    const revisions = capacityForLicense(
      { vehicles, matrix: reservationMatrix },
      {
        bookingQualification: {
          serviceProductCode: "taxi_reservation",
          requestedAt,
        },
        bookingRequirements: rawSampleReq.bookingRequirements,
      },
      "taxi",
    );
    assert.ok(
      Array.isArray(revisions) && revisions.length === 2,
      `offsetHours=${offsetHours}`,
    );
  }
});

test("DEV-5 Taipei midnight guard enforces 40-minute margin before 00:00 Asia/Taipei", () => {
  assert.equal(MIN_TAIPEI_MIDNIGHT_MARGIN_MS, 40 * 60_000);
  const exactly40m = Date.parse("2026-12-26T23:20:00+08:00");
  const under40m = Date.parse("2026-12-26T23:20:01+08:00");
  const almostMidnight = Date.parse("2026-12-26T23:59:59+08:00");
  const midnight = Date.parse("2026-12-27T00:00:00+08:00");

  assert.equal(msUntilTaipeiMidnight(exactly40m), 40 * 60_000);
  assert.equal(assertTaipeiMidnightMargin(exactly40m), 40 * 60_000);
  assert.equal(msUntilTaipeiMidnight(under40m), 40 * 60_000 - 1_000);
  assert.throws(
    () => assertTaipeiMidnightMargin(under40m),
    /taipei_midnight_window_too_close/,
  );
  assert.throws(
    () => assertTaipeiMidnightMargin(almostMidnight),
    /taipei_midnight_window_too_close/,
  );
  assert.equal(msUntilTaipeiMidnight(midnight), 86_400_000);
  assert.equal(assertTaipeiMidnightMargin(midnight), 86_400_000);
});

test("DEV-5 taxi_reservation default-off operational precondition and AI rejection readback", async () => {
  const { ServiceAreaService } = serviceAreaModule;
  const { RegulatoryRegistryService } = registryModule;
  const { AuditNotificationService } = auditModule;
  const { DriverProfileService } = driverProfileModule;
  const { OpsDispatchEventsService } = opsEventsModule;
  const { ServiceProductService } = serviceProductModule;
  const { VehicleEligibilityService } = vehicleEligibilityModule;
  const { VoiceBookingDraftService } = voiceDraftModule;
  const { VoiceDomainToolPorts } = voicePortsModule;
  const { VoiceHandoffToolPorts } = voiceHandoffPortsModule;
  const { VoiceContactService } = voiceContactModule;
  const { computePayloadHash } = canonicalJsonModule;

  const audit = new AuditNotificationService();
  const registry = new RegulatoryRegistryService(
    new OpsDispatchEventsService(new EventEmitter()),
    audit,
    new DriverProfileService(audit),
  );
  // 1. Raw default ServiceProductService & VehicleEligibilityService keep taxi_reservation disabled.
  const defaultProducts = new ServiceProductService(audit);
  const rawProduct =
    defaultProducts.getRuntimeServiceProductByType("taxi_reservation");
  assert.equal(rawProduct?.active, false);

  const defaultVehicles = new VehicleEligibilityService(
    registry,
    audit,
    undefined,
    defaultProducts,
  );
  assert.throws(
    () => defaultVehicles.listEligibleSupply("taxi_reservation"),
    (err) => err?.code === "SERVICE_PRODUCT_INACTIVE",
  );

  // Even after activating taxi_reservation in ServiceProductService without updating
  // DEFAULT_MATRIX (via enableServiceProductForSupply), dispatch still finds 0 eligible vehicles.
  const productOnlyActive = new ServiceProductService(audit);
  await productOnlyActive.createServiceProduct({
    serviceProductType: "taxi_reservation",
    displayName: "Taxi Reservation",
    timing: "reservation",
    active: true,
    defaultBillingMode: "meter",
  });
  const unpatchedMatrixVehicles = new VehicleEligibilityService(
    registry,
    audit,
    undefined,
    productOnlyActive,
  );
  assert.deepEqual(
    unpatchedMatrixVehicles.listEligibleSupply("taxi_reservation"),
    [],
  );

  // 2. Real VoiceBookingDraftService.qualifyResolved rejects scheduled booking when inactive.
  const areas = new ServiceAreaService(undefined, audit);
  const pickup = { lat: 24.92, lng: 121.23 };
  const dropoff = { lat: 24.921, lng: 121.231 };
  const started = new Date(Date.now() - 60_000).toISOString();
  const { record: area } = await areas.createServiceArea(
    {
      areaCode: "DEV5_OFF_TEST",
      displayName: "DEV-5 Disabled Reservation Test",
      geometry: { type: "circle", center: pickup, radiusMeters: 1_000 },
      serviceProductTypes: ["taxi_realtime", "taxi_reservation"],
      effectiveFrom: started,
    },
    { actorId: "dev5-off", actorType: "system" },
  );
  await areas.publishServiceArea(
    area.serviceAreaId,
    {},
    {
      actorId: "dev5-off",
      actorType: "system",
    },
  );

  const session = {
    voiceSessionId: "vs_dev5_off",
    callId: "call_dev5_off",
    resourceScopeId: "scope_dev5_off",
    controlOwner: "ai",
    dialogState: "active",
  };
  const scope = {
    scopeId: "scope_dev5_off",
    brandId: "brand_dev5_off",
    version: 1,
    status: "active",
    runtimeMapping: {
      runtimeProfileCode: "ordinary_taxi",
      serviceProductCode: "taxi_realtime",
    },
  };
  const validUntil = new Date(Date.now() + 600_000).toISOString();
  const stop = (id, coords) => ({
    locationRef: id,
    validUntil,
    address: {
      placeId: id,
      formattedAddress: `桃園市中壢區${id}`,
      lat: coords.lat,
      lng: coords.lng,
    },
  });
  const pickupStop = stop("audio-pickup", pickup);
  const dropoffStop = stop("audio-dropoff", dropoff);
  const slot = tomorrowTaipeiSlot(Date.now(), B02_PICKUP_TIME);
  const proposal = {
    proposalId: "prop_id_dev5_off",
    proposalRef: "prop_ref_dev5_off",
    operationRef: "op_ref_dev5_off",
    taskRef: "task_ref_dev5_off",
    intentId: "intent_dev5_off",
    voiceSessionId: session.voiceSessionId,
    effect: "create_booking",
    status: "awaiting_confirmation",
    locationEvidenceRefs: ["audio-pickup", "audio-dropoff"],
    payload: {
      taskRef: "task_ref_dev5_off",
      qualificationScope: { resourceScopeId: scope.scopeId, scopeVersion: 1 },
      pickupLocation: pickupStop,
      dropoffLocation: dropoffStop,
      timing: {
        mode: "scheduled",
        pickup_at: slot.iso,
        time_zone: "Asia/Taipei",
      },
      passengerCount: 1,
      luggageCount: 0,
      luggageSize: "standard",
      requiredCapabilities: [],
      productPreference: "ordinary_taxi",
    },
  };
  proposal.payloadHash = computePayloadHash(proposal.payload);

  let createdOrders = 0;
  let boundIntents = [];
  let appendedEvents = [];
  const fakeRepo = {
    findSessionById: async () => session,
    findResourceScopeById: async () => scope,
    findResolvedLocationByRef: async (_sid, ref) =>
      ref === "audio-pickup"
        ? pickupStop
        : ref === "audio-dropoff"
          ? dropoffStop
          : null,
    findProposalByRef: async () => proposal,
    bindIntentResource: async (entry) => {
      boundIntents.push(entry);
    },
    appendApplicationEvent: async (evt) => {
      appendedEvents.push(evt);
    },
  };

  const drafts = new VoiceBookingDraftService(
    fakeRepo,
    {
      resolve: async () => {
        throw Error("unused");
      },
    },
    areas,
    defaultProducts,
  );
  await assert.rejects(
    drafts.qualifyResolved(session.voiceSessionId, {
      pickup: pickupStop,
      dropoff: dropoffStop,
      timingMode: "scheduled",
      requestedAt: slot.iso,
      timeZone: "Asia/Taipei",
      productPreference: "ordinary_taxi",
      requirements: {
        passengerCount: 1,
        luggageCount: 0,
        luggageSize: "standard",
        requiredCapabilities: [],
        bookerContact: {
          name: "Synthetic",
          phone: SYNTHETIC_REVIEW_CALLER_NUMBER,
        },
        passengerContact: {
          name: "Synthetic",
          phone: SYNTHETIC_REVIEW_CALLER_NUMBER,
        },
        driverContactRole: "passenger",
      },
    }),
    (err) =>
      err?.code === "VOICE_PRODUCT_HANDOFF_REQUIRED" &&
      /taxi_reservation.*not active/i.test(
        err?.getResponse?.()?.error?.message ?? "",
      ),
  );

  // 3. Real VoiceDomainToolPorts.executeToolCall("respond_to_confirmation") returns rejected
  //    (never ok / booking_ref / succeeded) to the AI when taxi_reservation is inactive.
  const tx = { query: async () => ({ rows: [], rowCount: 0 }) };
  const ports = new VoiceDomainToolPorts(
    new VoiceHandoffToolPorts(fakeRepo, {}),
    undefined,
    undefined,
    {
      sessions: {},
      sessionRepository: {
        findAssertedCallerPhone: async () => SYNTHETIC_REVIEW_CALLER_NUMBER,
      },
      repository: fakeRepo,
      contacts: new VoiceContactService(),
      drafts,
      confirmation: {
        respondToProposalConfirmation: async ({ onConfirmed }) => {
          const effectOutcome = await onConfirmed(
            tx,
            proposal,
            "conf_dev5_off",
          );
          return {
            ok: true,
            status: "accepted",
            confirmationId: "conf_dev5_off",
            proposal,
            effectOutcome,
          };
        },
      },
      credential: "cred",
      commands: { enqueue: async () => {} },
    },
    undefined,
    undefined,
    {
      ownedMobility: {
        createVoiceOrder: async () => {
          createdOrders += 1;
          throw Error("must_not_create_order");
        },
      },
    },
  );
  const aiToolResult = await ports.executeToolCall(
    {
      name: "respond_to_confirmation",
      args: { proposal_ref: proposal.proposalRef, decision: "confirm" },
    },
    {
      claims: {
        voiceSessionId: session.voiceSessionId,
        resourceScopeId: scope.scopeId,
        servicePrincipalId: "voice-media-worker",
      },
      trustedContext: {
        executionRef: "exec_dev5_off",
        confirmationUtterance: "好，照這樣",
        sourceUtteranceRefs: ["utt_1"],
        assertedCallerPhone: SYNTHETIC_REVIEW_CALLER_NUMBER,
      },
      authorizedOrderIds: [],
      verifiedCallScope: {
        lineBindingId: "line_dev5_off",
        resourceScope: scope,
      },
      signal: AbortSignal.timeout(5_000),
    },
  );
  assert.equal(aiToolResult.tool, "respond_to_confirmation");
  assert.equal(aiToolResult.outcome, "rejected");
  assert.equal(aiToolResult.error_code, "CAPABILITY_UNAVAILABLE");
  assert.equal(aiToolResult.error_message, "Api Request Error");
  assert.deepEqual(aiToolResult.suggested_next_actions, ["request_handoff"]);
  assert.equal(aiToolResult.data?.booking_ref, undefined);
  assert.equal(aiToolResult.data?.receipt_status, undefined);
  assert.equal(createdOrders, 0);
  assert.deepEqual(boundIntents, [
    { intentId: proposal.intentId, status: "failed" },
  ]);
  assert.equal(appendedEvents.length, 1);
  assert.equal(appendedEvents[0].eventType, "create_booking_failed");
  assert.equal(
    appendedEvents[0].publicProjection.error_code,
    "CAPABILITY_UNAVAILABLE",
  );
  assert.equal(appendedEvents[0].publicProjection.receipt_status, "failed");
});

test("DEV-5 B02 readback mismatch rejects once, restates b02_timing, and stays failed/recovered while allowing strict B02 pass", async () => {
  const b02Slot = "2026-12-27T06:30:00+08:00";
  const silence = Buffer.alloc(160, 0xff);
  const tone = Buffer.alloc(160, 0x10);
  const runConverseScenario = async ({
    firstSlot,
    secondSlot,
    secondDecisionRole = "confirmation",
  }) => {
    let marker = 1;
    let callPhase = "await_first_readback";
    const queue = [];
    const report = {
      scenario: "B02",
      stage: "init",
      api: [],
      turns: [],
      diagnostics: {},
    };
    const live = {
      ready: true,
      busy: false,
      completed: 0,
      mediaSession: "s1",
      channel: "ch1",
      connection: "conn1",
      prompts: [],
      readback: Buffer.from([0x10]),
      armed: { session: "s1", confirmation: "cf1", sequence: 1, generation: 1 },
    };
    const rx = { count: 10, since: () => Buffer.from([0x10, 0x10]) };
    const playback = { drained: true };
    const bridge = {
      ariServer: {
        core: {
          getMediaAudioSummary: () => ({ buffering_markers_count: marker }),
        },
      },
    };
    const clips = new Map(dev5Branches.map((b) => [b, [tone, silence]]));
    const listen = () => ({
      write() {},
      finish: async () => "請問您要預約什麼時間？",
      stop() {},
    });
    const timer = setInterval(() => {
      if (queue.length) queue.shift();
      if (queue.length === 0) {
        if (callPhase === "await_first_readback" && report.turns.length === 1) {
          marker = 2;
          callPhase = "reject_sent";
        } else if (
          callPhase === "reject_sent" &&
          report.turns.at(-1)?.branch === "reject"
        ) {
          callPhase = "invalidated";
          live.completed += 1;
          rx.count += 5;
          live.armed = null;
        } else if (
          callPhase === "invalidated" &&
          report.turns.at(-1)?.branch === "b02_timing"
        ) {
          callPhase = "await_second_readback";
          marker = 3;
          live.armed = {
            session: "s1",
            confirmation: "cf2",
            sequence: 2,
            generation: 1,
          };
        } else if (
          callPhase === "await_second_readback" &&
          report.turns.at(-1)?.branch === "confirm"
        ) {
          callPhase = "consumed";
          live.decision = {
            role: secondDecisionRole,
            callHash: "dec2",
            sourceUtteranceRefs: ["utt_2"],
          };
          report.api.push({
            tool_name: "respond_to_confirmation",
            session_sha256: "sess",
            call_id_sha256: "dec2",
            outcome: "ok",
          });
        }
      }
    }, 5);
    const phaseVersions = {
      await_first_readback: 1,
      reject_sent: 2,
      invalidated: 3,
      await_second_readback: 4,
      consumed: 5,
    };
    const store = {
      readSlot: async () => {
        const base = {
          voice_session_id: "s1",
          control_owner: "ai",
          dialog_state: "active",
          handoff_queued: false,
          session_version: phaseVersions[callPhase],
          route_matches: true,
          effect: "create_booking",
          receipt_status: null,
          call_has_commit_receipt: false,
          order_id: null,
        };
        if (callPhase === "await_first_readback" && report.turns.length === 0) {
          return {
            ...base,
            confirmation_state: "absent",
            active_confirmation_id: null,
            state: null,
          };
        }
        if (callPhase === "await_first_readback" || callPhase === "reject_sent") {
          return {
            ...base,
            confirmation_state: "awaiting_answer",
            active_confirmation_id: "cf1",
            confirmation_id: "cf1",
            state: "awaiting_answer",
            armed_after_playback_seq: 1,
            playback_generation: 1,
            proposal_current: true,
            timing: firstSlot.timing,
            time_zone: firstSlot.timing === "scheduled" ? "Asia/Taipei" : null,
            pickup_at: firstSlot.pickup_at,
          };
        }
        if (callPhase === "invalidated") {
          return {
            ...base,
            confirmation_state: "invalidated",
            active_confirmation_id: null,
            confirmation_id: "cf1",
            state: "invalidated",
          };
        }
        if (callPhase === "await_second_readback") {
          return {
            ...base,
            confirmation_state: "awaiting_answer",
            active_confirmation_id: "cf2",
            confirmation_id: "cf2",
            state: "awaiting_answer",
            armed_after_playback_seq: 2,
            playback_generation: 1,
            proposal_ref: "prop2",
            proposal_current: true,
            readback_playback_id: "pb2",
            timing: secondSlot.timing,
            time_zone: secondSlot.timing === "scheduled" ? "Asia/Taipei" : null,
            pickup_at: secondSlot.pickup_at,
          };
        }
        return {
          ...base,
          confirmation_state: "consumed",
          active_confirmation_id: null,
          confirmation_id: "cf2",
          state: "consumed",
          armed_after_playback_seq: 2,
          playback_generation: 1,
          proposal_ref: "prop2",
          readback_playback_id: "pb2",
          receipt_status: "succeeded",
          order_id: "ord_2",
          timing: secondSlot.timing,
          time_zone: secondSlot.timing === "scheduled" ? "Asia/Taipei" : null,
          pickup_at: secondSlot.pickup_at,
        };
      },
      capturePresentation: async () => ({
        proposal: {
          proposalRef: "prop2",
          authoritativeReadback:
            secondSlot.timing === "scheduled" && secondSlot.pickup_at === b02Slot
              ? `請確認本次預約時間 ${b02Slot} (Asia/Taipei)：上車地點 中山路100號，下車地點 中央路20號，乘客 1 位。如果資料正確請告訴我確認。`
              : "即時叫車",
          expiresAt: new Date(Date.now() + 180_000).toISOString(),
          payload: {
            passengerCount: 1,
            timing: {
              mode: secondSlot.timing,
              ...(secondSlot.pickup_at
                ? { pickup_at: secondSlot.pickup_at, time_zone: "Asia/Taipei" }
                : {}),
            },
          },
        },
        playbackId: "pb2",
        playbackGeneration: 1,
        playbackSequence: 2,
        armedAtInputEpoch: 1,
      }),
      publicState: (s) => ({ ...s, session_sha256: "sess" }),
      readCancelPreviewSnapshot: async () => {
        throw Error("unexpected");
      },
    };
    try {
      const done = converse({
        run: {},
        fixture: {},
        clips,
        bridge,
        live,
        report,
        rx,
        playback,
        queue,
        signal: AbortSignal.timeout(2_500),
        store,
        listen,
        lifecycle: { b02PickupAt: b02Slot },
      });
      if (
        !secondSlot ||
        secondSlot.timing !== "scheduled" ||
        secondSlot.pickup_at !== b02Slot
      ) {
        await assert.rejects(
          done,
          (err) =>
            err.name === "TimeoutError" || err.cause?.name === "TimeoutError",
        );
      } else {
        await done;
      }
      return { report, live };
    } finally {
      clearInterval(timer);
    }
  };

  // Positive recovery: 1st readback is on_demand -> rejects once -> restates b02_timing -> 2nd scheduled matches -> confirms.
  const recoveredRun = await runConverseScenario({
    firstSlot: { timing: "on_demand", pickup_at: null },
    secondSlot: { timing: "scheduled", pickup_at: b02Slot },
  });
  assert.equal(recoveredRun.report.timing_mode, "on_demand");
  assert.equal(recoveredRun.report.pickup_slot_match, false);
  assert.equal(recoveredRun.report.first_readback_correct, false);
  assert.equal(recoveredRun.report.corrections, 1);
  assert.equal(recoveredRun.report.correction_answers, 1);
  assert.equal(
    answerQuestion(
      walkthroughSpeech.b02_timing_clarify.text,
      ["b02_request", "pickup", "dropoff"],
      { scenario: "B02" },
    ),
    "b02_timing",
  );
  assert.deepEqual(
    recoveredRun.report.turns.map((t) => t.branch),
    ["b02_request", "reject", "b02_timing", "confirm"],
  );

  // Check strict verdict is false while allowRecovered verdict is true.
  const baseVerdict = {
    ...recoveredRun.report,
    invite: 200,
    bye: 200,
    tx: { audible: 10 },
    rx: { audible: 10, lost: false, packets: 15 },
    forwarded: 15,
    playback: {
      ...recoveredRun.report.playback,
      received_frames: 15,
      confirmation_sha256: "cf",
      proposal_sha256: "pr",
    },
    answers: { given: 1, answers: [{ start_ms: 1 }] },
    turns: [
      { branch: "b02_request", after_rx_packets: 0 },
      { branch: "reject", after_rx_packets: 10 },
      { branch: "b02_timing", after_rx_packets: 15 },
      { branch: "confirm", after_rx_packets: 15 },
    ],
    final_session: { handoff_queued: false },
    session: { session_sha256: "sess" },
    decision: { role: "confirmation", source_count: 1 },
    connections: 3,
    diagnostics: {
      connections_by_role: { dialogue: 1, confirmation: 2 },
      tool_calls: [
        {
          tool: "respond_to_confirmation",
          accepted: true,
          role: "confirmation",
          socket: 3,
          decision: "confirm",
        },
      ],
      location_calls: [
        {
          tool: "prepare_booking",
          succeeded: true,
          pickup_ref_selected: true,
          dropoff_ref_selected: true,
        },
      ],
    },
    api: [
      { kind: "pbx_admission", status_code: 201 },
      ...[
        "resolve_location",
        "prepare_booking",
        "present_confirmation",
        "respond_to_confirmation",
      ].map((tool_name) => ({
        tool_name,
        session_sha256: "sess",
        outcome: "ok",
      })),
    ],
    tools: [
      "resolve_location",
      "prepare_booking",
      "present_confirmation",
      "respond_to_confirmation",
    ].map((toolName) => ({
      kind: "tool_call",
      toolName,
    })),
    recording: { verified: true },
    settlement: {
      recording: "completed",
      dispatch: "completed",
      order_bound: true,
    },
    consent: { connections: 0 },
    protocol_observed: true,
    usage: [{ socket: 1, input: 1, output: 1, total: 2, micros: 15 }],
    budget_stop: false,
    collector_errors: 0,
    counts: {
      orders: 1,
      jobs: 1,
      assignments: 1,
      tasks: 1,
      dispatch: 1,
      receipts: 1,
      consumed: 1,
    },
    booking: {
      timing_mode: "scheduled",
      dispatch_semantics: "reservation",
      pickup_matches_taipei: true,
      presentation_matches_db: true,
      requirements_match_proposal: true,
      qualification_matches_proposal: true,
      dispatch_qualification_matches_order: true,
      resource_reservations_matched: true,
      hold_status: "released",
      hold_expires_matches_release: true,
      hold_expires_matches_window_end: false,
      confirmation_sha256: "cf",
      proposal_sha256: "pr",
    },
    driver_acceptance: {
      accepted: true,
      order_status: "driver_accepted",
      order_version: 3,
      assignment_status: "accepted",
      task_status: "accepted",
      hold_status: "released",
      reservation_status: "occupied",
    },
  };
  assert.equal(verdict(baseVerdict), false);
  assert.equal(verdict(baseVerdict, { allowRecovered: true }), true);
  // Missing b02_timing after reject fails even allowRecovered.
  assert.equal(
    verdict(
      {
        ...baseVerdict,
        turns: [
          { branch: "b02_request", after_rx_packets: 0 },
          { branch: "reject", after_rx_packets: 10 },
          { branch: "confirm", after_rx_packets: 15 },
        ],
      },
      { allowRecovered: true },
    ),
    false,
  );
  // Negative: 2nd readback STILL on_demand -> never rejects a 2nd time, never confirms.
  const stuckRun = await runConverseScenario({
    firstSlot: { timing: "on_demand", pickup_at: null },
    secondSlot: { timing: "on_demand", pickup_at: null },
  });
  assert.equal(stuckRun.report.first_readback_correct, false);
  assert.equal(stuckRun.report.corrections, 1);
  assert.deepEqual(
    stuckRun.report.turns.map((t) => t.branch),
    ["b02_request", "reject", "b02_timing"],
  );
  assert.equal(stuckRun.live.decision, undefined);
});

test("cross-scenario policies strictly separate B01, B01-reject, and DEV-5 limits, connections, corrections, and budgets", () => {
  // 1. Policy invariants
  assert.equal(B01_POLICY, SCENARIO_POLICIES.B01);
  assert.equal(B01_REJECT_POLICY, SCENARIO_POLICIES["B01-reject"]);
  assert.throws(() => policyForScenario("unknown"), /invalid_case/);
  assert.throws(() => policyForScenario("toString"), /invalid_case/);
  assert.throws(() => policyForScenario(undefined), /invalid_case/);

  for (const scenario of ["B01", "B01-reject"]) {
    const p = policyForScenario(scenario);
    assert.equal(p.suite, "dev4");
    assert.deepEqual(p.cases, ["B01", "B01-reject"]);
    assert.equal(p.maxCallsPerRun, 2);
    assert.equal(p.maxTurns, 10);
    assert.equal(p.maxCallMs, 235_000);
    assert.equal(p.pardonLimit, 2);
    assert.equal(p.maxRepeatedAnswers, 2);
    assert.equal(p.maxReadbackCorrections, 0);
    assert.equal(p.maxConfirmationConnections, 3);
    assert.equal(p.maxConnections, 4);
    assert.equal(p.maxConsentConnections, 1);
    assert.equal(p.perCallConnections, 5);
    assert.equal(p.pairConnections, 10);
    assert.equal(p.taskMaxBudgetUsd, 8.0);
    assert.equal(p.finalSpendMicros, 4_690_760);
    assert.equal(p.transferableToSip, false);
  }
  assert.equal(DEV4_POLICY.taskMaxBudgetUsdMicros, 8_000_000);
  assert.equal(DEV5_POLICY.taskMaxBudgetUsdMicros, 5_000_000);
  assert.equal(DEV5_POLICY.maxCallsPerRun, 6);
  assert.equal(DEV5_POLICY.maxTurns, 14);
  assert.equal(DEV5_POLICY.maxCallMs, 355_000);
  assert.equal(DEV5_POLICY.maxReadbackCorrections, 1);
  assert.equal(DEV5_POLICY.maxConfirmationConnections, 4);
  assert.equal(DEV5_POLICY.maxConnections, 5);
  assert.equal(DEV5_POLICY.maxConsentConnections, 1);
  assert.equal(DEV5_POLICY.perCallConnections, 6);
  assert.equal(DEV5_POLICY.transferableToSip, false);

  for (const scenario of ["B03", "C01-B04"]) {
    const p = policyForScenario(scenario);
    assert.equal(p.suite, "dev5");
    assert.equal(p.maxTurns, 14);
    assert.equal(p.maxCallMs, 355_000);
    assert.equal(p.maxReadbackCorrections, 0);
    assert.equal(p.maxConfirmationConnections, 3);
    assert.equal(p.maxConnections, 4);
    assert.equal(p.perCallConnections, 5);
    assert.equal(p.transferableToSip, false);
  }
  assert.equal(policyForScenario("B02").maxReadbackCorrections, 1);
  assert.equal(policyForScenario("B02").maxConnections, 5);
  assert.equal(policyForScenario("B02").perCallConnections, 6);

  // 2. nextTurn turn limits & readback-correction isolation
  const openSession = { ...pending.session, confirmation_state: "absent" };
  for (const scenario of ["B01", "B01-reject"]) {
    assert.equal(
      nextTurn({
        ...pending,
        scenario,
        session: openSession,
        history: Array(9).fill("request"),
        question: "上車在哪裡",
      }),
      "pickup",
    );
    assert.throws(
      () =>
        nextTurn({
          ...pending,
          scenario,
          session: openSession,
          history: Array(10).fill("request"),
          question: "上車在哪裡",
        }),
      /turn_limit/,
    );
    // B01/B01-reject never enter DEV-5 readback-correction continuation
    assert.equal(
      nextTurn({
        ...pending,
        scenario,
        session: {
          ...pending.session,
          confirmation_state: "invalidated",
          active_confirmation_id: null,
        },
        corrections: 1,
        question: "上車在哪裡",
      }),
      null,
    );
    // Mismatched scheduled timing readback returns null (never "reject" correction)
    assert.equal(
      nextTurn({
        ...pending,
        scenario,
        session: { ...pending.session, timing: "scheduled" },
      }),
      null,
    );
  }
  for (const scenario of ["B02", "B03", "C01-B04"]) {
    assert.equal(
      nextTurn({
        ...pending,
        scenario,
        session: openSession,
        history: Array(13).fill("request"),
        question: "上車在哪裡",
      }),
      "pickup",
    );
    assert.throws(
      () =>
        nextTurn({
          ...pending,
          scenario,
          session: openSession,
          history: Array(14).fill("request"),
          question: "上車在哪裡",
        }),
      /turn_limit/,
    );
  }
  for (const scenario of ["B03", "C01-B04"]) {
    assert.equal(
      nextTurn({
        ...pending,
        scenario,
        session: {
          ...pending.session,
          confirmation_state: "invalidated",
          active_confirmation_id: null,
        },
        corrections: 1,
        question: "上車在哪裡",
      }),
      null,
    );
  }

  // 3. callCost per-scenario connection & consent ceilings
  const sample = usageSample({ promptTokenCount: 100, totalTokenCount: 120 });
  const makeUsage = (n) =>
    Array.from({ length: n }, (_, i) => ({ socket: i + 1, ...sample }));
  for (const scenario of ["B01", "B01-reject", "B03", "C01-B04"]) {
    assert.equal(
      callCost({
        scenario,
        connections: 4,
        usage: makeUsage(4),
        geo_micros: 0,
        consent: { connections: 1, usage: [] },
      }).cost_micros,
      4 * sample.micros + unmeteredConsentMicros,
    );
    assert.throws(
      () =>
        callCost({
          scenario,
          connections: 5,
          usage: makeUsage(5),
          geo_micros: 0,
        }),
      /budget_unverified/,
    );
    assert.throws(
      () =>
        callCost({
          scenario,
          connections: 1,
          usage: makeUsage(1),
          geo_micros: 0,
          consent: { connections: 2, usage: [] },
        }),
      /budget_unverified/,
    );
  }
  assert.equal(
    callCost({
      scenario: "B02",
      connections: 5,
      usage: makeUsage(5),
      geo_micros: 0,
      consent: { connections: 1, usage: [] },
    }).cost_micros,
    5 * sample.micros + unmeteredConsentMicros,
  );
  assert.throws(
    () =>
      callCost({
        scenario: "B02",
        connections: 6,
        usage: makeUsage(6),
        geo_micros: 0,
      }),
    /budget_unverified/,
  );
  assert.throws(
    () =>
      callCost({
        scenario: "B02",
        connections: 1,
        usage: makeUsage(1),
        geo_micros: 0,
        consent: { connections: 2, usage: [] },
      }),
    /budget_unverified/,
  );
  assert.throws(
    () =>
      callCost({
        scenario: "unknown",
        connections: 0,
        usage: [],
        geo_micros: 0,
      }),
    /budget_unverified/,
  );

  // 4. observeVertex per-scenario connection & consent stops
  class DummySocket extends EventTarget {}
  for (const [scenario, allowed] of [
    ["B01", 4],
    ["B01-reject", 4],
    ["B02", 5],
    ["B03", 4],
    ["C01-B04", 4],
  ]) {
    const stops = [];
    const Observed = observeVertex(DummySocket, {
      endpoint,
      contracts,
      scenario,
      publish: () => {},
      stop: () => stops.push("stop"),
    });
    for (let i = 0; i < allowed; i++) new Observed(endpoint);
    assert.equal(stops.length, 0, `${scenario} allowed ${allowed}`);
    new Observed(endpoint);
    assert.equal(stops.length, 1, `${scenario} stops at ${allowed + 1}`);

    const consentStops = [];
    const ConsentObserved = observeVertex(DummySocket, {
      endpoint,
      contracts,
      scenario,
      consent: () => true,
      publish: () => {},
      stop: () => consentStops.push("stop"),
    });
    new ConsentObserved(endpoint);
    assert.equal(consentStops.length, 0, `${scenario} allows 1 consent`);
    new ConsentObserved(endpoint);
    assert.equal(consentStops.length, 1, `${scenario} stops at 2 consent`);
  }

  // 5. authorizeBudget per-policy call count & spend caps
  assert.equal(
    authorizeBudget(33, 1, 6_000_000, { policy: DEV4_POLICY, callCount: 2 }),
    6_000_000,
  );
  assert.throws(
    () => authorizeBudget(33, 1, 0, { policy: DEV4_POLICY, callCount: 3 }),
    /budget_exhausted/,
  );
  assert.equal(
    authorizeBudget(37, 1, 2_250_000, { policy: DEV5_POLICY, callCount: 3 }),
    2_250_000,
  );
  assert.throws(
    () =>
      authorizeBudget(37, 1, 2_250_001, { policy: DEV5_POLICY, callCount: 3 }),
    /budget_exhausted/,
  );
  assert.equal(
    authorizeBudget(37, 1, 0, { policy: DEV5_POLICY, callCount: 6 }),
    0,
  );
  assert.throws(
    () => authorizeBudget(37, 1, 0, { policy: DEV5_POLICY, callCount: 8 }),
    /budget_exhausted/,
  );

  // 6. supervise.mjs sanitizeCallSnapshot enforces scenario-specific maxConnections
  const b01Clean = sanitizeCallSnapshot({
    scenario: "B01",
    connections: 4,
    usage: [
      { socket: 4, ...sample },
      { socket: 5, ...sample },
    ],
  });
  assert.equal(b01Clean.connections, 4);
  assert.deepEqual(b01Clean.usage, [{ socket: 4, ...sample }]);
  const b01Over = sanitizeCallSnapshot({
    scenario: "B01",
    connections: 5,
    usage: [],
  });
  assert.equal(b01Over.connections, undefined);
  const b02Clean = sanitizeCallSnapshot({
    scenario: "B02",
    connections: 5,
    usage: [
      { socket: 5, ...sample },
      { socket: 6, ...sample },
    ],
  });
  assert.equal(b02Clean.connections, 5);
  assert.deepEqual(b02Clean.usage, [{ socket: 5, ...sample }]);
  const b02Over = sanitizeCallSnapshot({
    scenario: "B02",
    connections: 6,
    usage: [],
  });
  assert.equal(b02Over.connections, undefined);
});

test("Run #37 socket lifecycle, async usage flush, and dialogue vs judgment billing separation", async () => {
  const endpoint = hosting.hostedNativeVoiceEndpoint({
    provider: "gemini_vertex",
    project: profile.project,
    location: profile.region,
    modelId: profile.model,
    apiVersion: profile.protocol,
  });
  const dialogueSetup = {
    setup: {
      tools: [
        {
          functionDeclarations: [
            { name: "resolve_location" },
            { name: "prepare_booking" },
          ],
        },
      ],
    },
  };
  const confirmSetup = {
    setup: {
      tools: [
        {
          functionDeclarations: [{ name: "respond_to_confirmation" }],
        },
      ],
    },
  };
  class ControlledSocket extends EventTarget {
    sent = [];
    send(data) {
      this.sent.push(data);
    }
    emitMessage(data) {
      this.dispatchEvent(new MessageEvent("message", { data }));
    }
    emitClose(code) {
      this.dispatchEvent(Object.assign(new Event("close"), { code }));
    }
  }
  const usage1 = {
    promptTokenCount: 1435,
    responseTokenCount: 97,
    totalTokenCount: 1532,
  };
  const usage2 = {
    promptTokenCount: 600,
    responseTokenCount: 80,
    totalTokenCount: 680,
  };
  const sample1 = usageSample(usage1);
  const sample2 = usageSample(usage2);
  const consentUsage = {
    promptTokenCount: 200,
    responseTokenCount: 10,
    totalTokenCount: 210,
  };
  const consentSample = usageSample(consentUsage);
  const makeHarness = ({ isConsent = () => false } = {}) => {
    let tick = 0;
    const now = () => ++tick * 10;
    const created = [];
    const trace = [];
    const judged = [];
    const live = { completed: 0, now };
    const report = {
      ...profile,
      scenario: "B02",
      candidate_sha: "a".repeat(40),
      api: [],
      tools: [],
      turns: [],
      failures: [],
      connections: 0,
      usage: [],
      geo_micros: 125,
      diagnostics: { codes: [], issues: [] },
    };
    const abort = new AbortController();
    const receive = workerMessages({
      live,
      report,
      trace,
      judged,
      abort,
      collector: { observe() {} },
    });
    const Observed = observeVertex(
      class extends ControlledSocket {
        constructor(url, options) {
          super(url, options);
          created.push(this);
        }
      },
      {
        endpoint,
        scenario: "B02",
        contracts,
        consent: isConsent,
        publish: (msg) => receive(msg),
        stop: () => {
          report.budget_stop = true;
          abort.abort();
        },
        readback: {
          now,
          active: () => false,
          stats: { dialogue: {} },
          frame() {},
          nudged() {},
          respond() {},
        },
      },
    );
    return { Observed, created, trace, judged, live, report };
  };

  // Case 1: Reconnected dialogue socket WITHOUT usageMetadata (Run #37 pattern)
  {
    const h = makeHarness();
    const s1 = new h.Observed(endpoint);
    s1.send(JSON.stringify(dialogueSetup));
    s1.emitMessage(JSON.stringify({ setupComplete: {} }));
    s1.emitMessage(
      JSON.stringify({
        usageMetadata: usage1,
        serverContent: { turnComplete: true },
      }),
    );
    s1.emitClose(1006);

    const s2 = new h.Observed(endpoint);
    s2.send(JSON.stringify(dialogueSetup));
    s2.emitMessage(JSON.stringify({ setupComplete: {} }));
    s2.emitClose(1000);

    await h.Observed.flush(500);
    describeCall(h);
    h.report.consent = { connections: 1, usage: [] };

    assert.equal(h.report.connections, 2);
    assert.deepEqual(h.report.diagnostics.connections_by_role, {
      dialogue: 2,
      confirmation: 0,
    });
    assert.deepEqual(h.report.diagnostics.judgments, []);
    assert.equal(h.report.usage.length, 1);
    assert.equal(h.report.usage[0].socket, 1);
    assert.equal(h.report.usage[0].micros, sample1.micros);
    assert.equal(h.report.diagnostics.socket_lifecycle.length, 2);
    const [lc1, lc2] = h.report.diagnostics.socket_lifecycle;
    assert.equal(lc1.role, "dialogue");
    assert.equal(lc1.close_code, 1006);
    assert.equal(lc1.last_event, "closed");
    assert.equal(lc1.usage_events, 1);
    assert.equal(lc2.role, "dialogue");
    assert.equal(lc2.close_code, 1000);
    assert.equal(lc2.last_event, "closed");
    assert.equal(lc2.usage_events, 0);
    assert.ok(lc1.ready_ms !== null && lc2.ready_ms !== null);
    assert.throws(() => callCost(h.report), /budget_unverified/);
    assert.equal(formatSafeStructuredLog(h.report), JSON.stringify(h.report));

    // Must never price or pass a call with an unmetered dialogue socket.
    const summary = {
      prior_micros: 984_427,
      run_micros: 0,
      cumulative_micros: 984_427,
      calls: [h.report],
    };
    const executed = ["B02"];
    try {
      Object.assign(h.report, callCost(h.report));
      summary.run_micros += h.report.cost_micros;
      summary.cumulative_micros += h.report.cost_micros;
    } catch {
      summary.run_micros = summary.cumulative_micros = null;
      h.report.budget_stop = true;
    }
    if (!h.report.budget_stop) executed.push("B03", "C01-B04");
    assert.equal(h.report.budget_stop, true);
    assert.equal(summary.run_micros, null);
    assert.equal(summary.cumulative_micros, null);
    assert.deepEqual(executed, ["B02"]);
  }

  // Case 2: Reconnected dialogue socket WITH complete async Blob usageMetadata
  // delivered right before publishReadback's final "readback_stats" flush.
  {
    let consentMode = true;
    const h = makeHarness({ isConsent: () => consentMode });
    const consentSock = new h.Observed(endpoint);
    consentMode = false;
    const s1 = new h.Observed(endpoint);
    s1.send(JSON.stringify(dialogueSetup));
    s1.emitMessage(JSON.stringify({ setupComplete: {} }));
    s1.emitMessage(JSON.stringify({ usageMetadata: usage1 }));
    s1.emitClose(1011);

    const s2 = new h.Observed(endpoint);
    s2.send(JSON.stringify(dialogueSetup));
    s2.emitMessage(JSON.stringify({ setupComplete: {} }));

    const channel = new EventEmitter();
    channel.connected = true;
    const sentMessages = [];
    const finalReceived = new Promise((resolve) => {
      channel.send = (msg, cb) => {
        sentMessages.push(msg);
        cb?.();
        if (msg.readback_stats) resolve();
      };
    });
    const fakeReadback = {
      now: h.live.now,
      stats: { snapshot_ms: null },
      onChange: undefined,
    };
    const stopPublish = publishReadback(channel, fakeReadback, 60_000, {
      beforeFinal: () => h.Observed.flush(500),
    });

    // Deliver both consent and socket-2 usage as async Blobs right before teardown.
    consentSock.emitMessage(
      new Blob([JSON.stringify({ usageMetadata: consentUsage })]),
    );
    s2.emitMessage(new Blob([JSON.stringify({ usageMetadata: usage2 })]));
    s2.emitClose(1000);
    // Request final readback stats immediately, before awaiting Blob decode.
    channel.emit("message", "readback_stats");
    await finalReceived;
    stopPublish();

    describeCall(h);
    assert.equal(h.report.usage.length, 2);
    assert.equal(h.report.consent.usage.length, 1);
    assert.equal(h.report.diagnostics.socket_lifecycle[0].usage_events, 1);
    assert.equal(h.report.diagnostics.socket_lifecycle[1].usage_events, 1);
    assert.equal(h.report.diagnostics.socket_lifecycle[1].close_code, 1000);
    const priced = callCost(h.report);
    assert.equal(
      priced.usage_upper_micros,
      sample1.micros + sample2.micros + consentSample.micros,
    );
    assert.equal(
      priced.cost_micros,
      sample1.micros + sample2.micros + consentSample.micros + 125,
    );
    // Dialogue reconnection still fails strict verdict (never treated as passed).
    assert.equal(h.report.diagnostics.connections_by_role.dialogue, 2);
    assert.equal(verdict({ ...h.report, ...priced }), false);
  }

  // A prior metered frame on the same connection is insufficient if a
  // later observation could not be drained before the terminal IPC reply.
  for (const mode of ["ok", "delayed", "rejected", "disconnected"]) {
    const h = makeHarness();
    const socket = new h.Observed(endpoint);
    socket.send(JSON.stringify(dialogueSetup));
    socket.emitMessage(JSON.stringify({ setupComplete: {} }));
    socket.emitMessage(JSON.stringify({ usageMetadata: usage1 }));
    assert.equal(await h.Observed.flush(500), true);
    let release;
    const pending = new Promise((resolve) => {
      release = resolve;
    });
    class DelayedBlob extends Blob {
      async text() {
        await pending;
        return super.text();
      }
    }
    const data = JSON.stringify({ usageMetadata: usage2 });
    socket.emitMessage(mode === "delayed" ? new DelayedBlob([data]) : data);
    socket.emitClose(1000);
    const child = Object.assign(new EventEmitter(), { connected: true });
    const parent = Object.assign(new EventEmitter(), { connected: true });
    child.send = (msg, cb) => {
      parent.emit("message", msg);
      cb();
    };
    parent.send = (msg, cb) => {
      if (mode === "disconnected") parent.emit("disconnect");
      else child.emit("message", msg);
      cb();
    };
    const observation = observeRoute(h.live.now);
    const stop = publishReadback(child, observation, 60_000, {
      beforeFinal: () => {
        if (mode === "rejected") throw Error("observer_failure");
        return h.Observed.flush(500);
      },
    });
    try {
      await collectReadback(parent, h.report.diagnostics, {
        requireUsageFlush: true,
      });
      if (mode === "ok") {
        assert.equal(h.report.usage.length, 2);
        assert.equal(
          callCost(h.report).cost_micros,
          sample1.micros + sample2.micros + 125,
        );
      } else {
        if (mode === "delayed") assert.equal(h.report.usage.length, 1);
        assert.throws(() => callCost(h.report), /budget_unverified/);
        const snapshot = sanitizeCallSnapshot(h.report);
        assert.equal(snapshot.diagnostics.usage_flush_failed, true);
        assert.throws(() => callCost(snapshot), /budget_unverified/);
      }
      assert.equal(parent.listenerCount("message"), 0);
      assert.equal(parent.listenerCount("disconnect"), 0);
    } finally {
      stop();
      observation.restore();
      release();
      assert.equal(await h.Observed.flush(500), true);
    }
    assert.equal(h.report.usage.length, 2);
    if (mode !== "ok")
      assert.throws(() => callCost(h.report), /budget_unverified/);
  }

  // Case 3: Isolated judgment socket WITHOUT usageMetadata -> priced at unmeteredJudgmentMicros
  {
    const h = makeHarness();
    const s1 = new h.Observed(endpoint);
    s1.send(JSON.stringify(dialogueSetup));
    s1.emitMessage(JSON.stringify({ setupComplete: {} }));
    s1.emitMessage(JSON.stringify({ usageMetadata: usage1 }));

    const s2 = new h.Observed(endpoint);
    s2.send(JSON.stringify(confirmSetup));
    s2.emitMessage(JSON.stringify({ setupComplete: {} }));
    s2.emitClose(1000);

    await h.Observed.flush(500);
    describeCall(h);
    assert.equal(h.report.connections, 2);
    assert.deepEqual(h.report.diagnostics.connections_by_role, {
      dialogue: 1,
      confirmation: 1,
    });
    assert.equal(h.report.diagnostics.judgments.length, 1);
    assert.equal(h.report.diagnostics.judgments[0].socket, 2);
    assert.equal(h.report.usage.length, 1);
    assert.equal(h.report.diagnostics.socket_lifecycle[1].role, "confirmation");
    assert.equal(h.report.diagnostics.socket_lifecycle[1].usage_events, 0);
    const priced = callCost(h.report);
    assert.equal(
      priced.usage_upper_micros,
      sample1.micros + unmeteredJudgmentMicros,
    );
    assert.equal(
      priced.cost_micros,
      sample1.micros + unmeteredJudgmentMicros + 125,
    );
  }
});

test(
  "billing flush accounting covers budget_stop, async rejection, zero connections, missing signal, graceful close, SIGKILL, and legacy receipts",
  { timeout: 15000 },
  async (t) => {
    const endpoint = hosting.hostedNativeVoiceEndpoint({
      provider: "gemini_vertex",
      project: profile.project,
      location: profile.region,
      modelId: profile.model,
      apiVersion: profile.protocol,
    });
    const dialogueSetup = {
      setup: {
        tools: [
          {
            functionDeclarations: [
              { name: "resolve_location" },
              { name: "prepare_booking" },
            ],
          },
        ],
      },
    };
    class ControlledSocket extends EventTarget {
      sent = [];
      send(data) {
        this.sent.push(data);
      }
      emitMessage(data) {
        this.dispatchEvent(new MessageEvent("message", { data }));
      }
      emitClose(code) {
        this.dispatchEvent(Object.assign(new Event("close"), { code }));
      }
    }
    const usage1 = {
      promptTokenCount: 1435,
      responseTokenCount: 97,
      totalTokenCount: 1532,
    };
    const usage2 = {
      promptTokenCount: 600,
      responseTokenCount: 80,
      totalTokenCount: 680,
    };
    const sample1 = usageSample(usage1);
    const sample2 = usageSample(usage2);
    assert.equal(sample1.micros + 125, 5594);
    assert.equal(sample1.micros + sample2.micros + 125, 8354);

    const makeHarness = () => {
      let tick = 0;
      const now = () => ++tick * 10;
      const trace = [];
      const judged = [];
      const live = { completed: 0, now };
      const report = {
        ...profile,
        scenario: "B02",
        candidate_sha: "a".repeat(40),
        api: [],
        tools: [],
        turns: [],
        failures: [],
        connections: 0,
        usage: [],
        geo_micros: 125,
        cost_micros: null,
        budget_stop: false,
        stage: "verdict",
        diagnostics: { codes: [], issues: [] },
      };
      const abort = new AbortController();
      const receive = workerMessages({
        live,
        report,
        trace,
        judged,
        abort,
        collector: { observe() {} },
      });
      const Observed = observeVertex(ControlledSocket, {
        endpoint,
        scenario: "B02",
        contracts,
        consent: () => false,
        publish: (msg) => receive(msg),
        stop: () => {
          report.budget_stop = true;
          abort.abort();
        },
      });
      return { Observed, live, report };
    };

    const runChargeBlock = (report) => {
      const summary = {
        run_micros: 0,
        cumulative_micros: 0,
        stage: "calls",
      };
      try {
        Object.assign(report, callCost(report));
        summary.run_micros += report.cost_micros;
        summary.cumulative_micros += report.cost_micros;
      } catch {
        summary.run_micros = summary.cumulative_micros = null;
        report.budget_stop = true;
      }
      if (report.budget_stop) summary.stage = "budget_stop";
      return summary;
    };

    // 1. Accounting & budget_stop with preserved observed usage across terminal modes.
    for (const mode of [
      "ok",
      "delayed",
      "rejected_sync",
      "rejected_async",
      "disconnected",
    ]) {
      const h = makeHarness();
      const socket = new h.Observed(endpoint);
      socket.send(JSON.stringify(dialogueSetup));
      socket.emitMessage(JSON.stringify({ setupComplete: {} }));
      socket.emitMessage(JSON.stringify({ usageMetadata: usage1 }));
      assert.equal(await h.Observed.flush(500), true);
      let release;
      const pending = new Promise((resolve) => {
        release = resolve;
      });
      class DelayedBlob extends Blob {
        async text() {
          await pending;
          return super.text();
        }
      }
      const data = JSON.stringify({ usageMetadata: usage2 });
      socket.emitMessage(mode === "delayed" ? new DelayedBlob([data]) : data);
      socket.emitClose(1000);
      const child = Object.assign(new EventEmitter(), { connected: true });
      const parent = Object.assign(new EventEmitter(), { connected: true });
      child.send = (msg, cb) => {
        parent.emit("message", msg);
        cb();
      };
      parent.send = (msg, cb) => {
        if (mode === "disconnected") parent.emit("disconnect");
        else child.emit("message", msg);
        cb();
      };
      const observation = observeRoute(h.live.now);
      const stop = publishReadback(child, observation, 60_000, {
        beforeFinal: () => {
          if (mode === "rejected_sync") throw Error("observer_failure");
          if (mode === "rejected_async")
            return Promise.reject(Error("observer_async_failure"));
          return h.Observed.flush(500);
        },
      });
      try {
        await collectReadback(parent, h.report.diagnostics, {
          requireUsageFlush: true,
        });
        const summary = runChargeBlock(h.report);
        if (mode === "ok") {
          assert.equal(h.report.usage.length, 2);
          assert.equal(h.report.cost_micros, 8354);
          assert.equal(summary.run_micros, 8354);
          assert.equal(summary.cumulative_micros, 8354);
          assert.equal(h.report.budget_stop, false);
          assert.equal(h.report.diagnostics.usage_flush_failed, undefined);
        } else {
          const expectedUsageCount = mode === "delayed" ? 1 : 2;
          const expectedObservedMicros = mode === "delayed" ? 5594 : 8354;
          assert.equal(h.report.usage.length, expectedUsageCount);
          assert.equal(h.report.budget_stop, true);
          assert.equal(summary.stage, "budget_stop");
          assert.equal(summary.run_micros, null);
          assert.equal(summary.cumulative_micros, null);
          assert.equal(h.report.diagnostics.usage_flush_failed, true);
          const snapshot = sanitizeCallSnapshot(h.report, "a".repeat(40));
          assert.equal(snapshot.diagnostics.usage_flush_failed, true);
          assert.equal(
            resolveObservedUsageMicros([snapshot]),
            expectedObservedMicros,
          );
          assert.throws(() => callCost(snapshot), /budget_unverified/);
        }
      } finally {
        stop();
        observation.restore();
        release();
        assert.equal(await h.Observed.flush(500), true);
      }
    }

    // 2. Zero connections remain billable at zero provider cost even if flush failed,
    // while any opened consent connection still fails closed.
    assert.deepEqual(
      callCost({
        connections: 0,
        usage: [],
        geo_micros: 0,
        diagnostics: { usage_flush_failed: true },
      }),
      { usage_upper_micros: 0, cost_micros: 0 },
    );
    assert.deepEqual(
      callCost({
        connections: 0,
        usage: [],
        geo_micros: 125,
        consent: { connections: 0, usage: [] },
        diagnostics: { usage_flush_failed: true },
      }),
      { usage_upper_micros: 0, cost_micros: 125 },
    );
    assert.throws(
      () =>
        callCost({
          connections: 0,
          usage: [],
          geo_micros: 0,
          consent: { connections: 1, usage: [] },
          diagnostics: { usage_flush_failed: true },
        }),
      /budget_unverified/,
    );

    // 3. Missing or non-boolean success signal fails closed when connections > 0.
    {
      const observation = observeRoute();
      const child = Object.assign(new EventEmitter(), { connected: true });
      const parent = Object.assign(new EventEmitter(), { connected: true });
      child.send = (msg, cb) => {
        parent.emit("message", msg);
        cb();
      };
      parent.send = (msg, cb) => {
        child.emit("message", msg);
        cb();
      };
      const stopNoHook = publishReadback(child, observation, 60_000);
      const diagNoHook = {};
      try {
        await collectReadback(parent, diagNoHook, { requireUsageFlush: true });
        assert.equal(diagNoHook.readback_final, 1);
        assert.ok(diagNoHook.readback);
        assert.equal(diagNoHook.usage_flush_failed, true);
        assert.throws(
          () =>
            callCost({
              connections: 1,
              usage: [{ socket: 1, ...sample1 }],
              geo_micros: 125,
              diagnostics: diagNoHook,
            }),
          /budget_unverified/,
        );
      } finally {
        stopNoHook();
        observation.restore();
      }

      const obsTruthy = observeRoute();
      const childTruthy = Object.assign(new EventEmitter(), {
        connected: true,
      });
      const parentTruthy = Object.assign(new EventEmitter(), {
        connected: true,
      });
      const sentTruthy = [];
      childTruthy.send = (msg, cb) => {
        sentTruthy.push(msg);
        parentTruthy.emit("message", msg);
        cb();
      };
      parentTruthy.send = (msg, cb) => {
        childTruthy.emit("message", msg);
        cb();
      };
      const stopTruthy = publishReadback(childTruthy, obsTruthy, 60_000, {
        beforeFinal: () => 1,
      });
      const diagTruthy = {};
      try {
        await collectReadback(parentTruthy, diagTruthy, {
          requireUsageFlush: true,
        });
        assert.equal(sentTruthy.at(-1).usage_flushed, false);
        assert.equal(diagTruthy.readback_final, 1);
        assert.equal(diagTruthy.usage_flush_failed, true);
        assert.throws(
          () =>
            callCost({
              connections: 1,
              usage: [{ socket: 1, ...sample1 }],
              geo_micros: 125,
              diagnostics: diagTruthy,
            }),
          /budget_unverified/,
        );
      } finally {
        stopTruthy();
        obsTruthy.restore();
      }

      const obsDirect = observeRoute();
      try {
        const validStats = obsDirect.stats;
        for (const badReply of [
          { readback_stats: validStats, usage_flushed: "true" },
          { readback_stats: { invalid: true }, usage_flushed: true },
        ]) {
          const p = Object.assign(new EventEmitter(), {
            connected: true,
            send(_msg, cb) {
              this.emit("message", badReply);
              cb?.();
            },
          });
          const diag = {};
          await collectReadback(p, diag, { requireUsageFlush: true });
          assert.equal(diag.usage_flush_failed, true);
          assert.throws(
            () =>
              callCost({
                connections: 1,
                usage: [{ socket: 1, ...sample1 }],
                geo_micros: 125,
                diagnostics: diag,
              }),
            /budget_unverified/,
          );
        }
      } finally {
        obsDirect.restore();
      }
    }

    // 4. Real child IPC: graceful close succeeds; SIGKILL before or during beforeFinal fails closed.
    const spawnPublisher = (beforeFinalExpr) => {
      const proc = spawn(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
          import { publishReadback } from "./readback-ipc.mjs";
          import { observeReadback } from "./readback-observation.mjs";
          const noop = () => {};
          const gemini = { appendApplicationEvent: noop, requestConfirmationDecision: noop };
          const route = { handleInboundAudio: noop };
          const echo = { checkAnswerPacket: noop, canIsolateAnswer: noop, dispose: noop };
          const observation = observeReadback({ route, echo, gemini });
          publishReadback(process, observation, 50, { beforeFinal: ${beforeFinalExpr} });
          gemini.appendApplicationEvent({ event_type: "confirmation_readback_completed" });
        `,
        ],
        {
          cwd: new URL(".", import.meta.url),
          stdio: ["ignore", "ignore", "inherit", "ipc"],
        },
      );
      const exited = once(proc, "exit");
      t.after(async () => {
        if (proc.exitCode === null && proc.signalCode === null)
          proc.kill("SIGKILL");
        await exited;
      });
      return { proc, exited };
    };

    // 4a. Graceful close with verified usage flush.
    {
      const { proc, exited } = spawnPublisher("() => Promise.resolve(true)");
      const diagnostics = {};
      watchReadback(proc, diagnostics);
      await once(proc, "message", { signal: t.signal });
      await collectReadback(proc, diagnostics, { requireUsageFlush: true });
      assert.equal(diagnostics.readback_final, 1);
      assert.equal(diagnostics.usage_flush_failed, undefined);
      assert.equal(
        callCost({
          connections: 1,
          usage: [{ socket: 1, ...sample1 }],
          geo_micros: 125,
          diagnostics,
        }).cost_micros,
        5594,
      );
      proc.disconnect();
      const [code, signal] = await exited;
      assert.equal(code, 0);
      assert.equal(signal, null);
    }

    // 4b. SIGKILL before collectReadback.
    {
      const { proc, exited } = spawnPublisher("() => new Promise(() => {})");
      const diagnostics = {};
      watchReadback(proc, diagnostics);
      await once(proc, "message", { signal: t.signal });
      proc.kill("SIGKILL");
      const [, signal] = await exited;
      assert.equal(signal, "SIGKILL");
      await collectReadback(proc, diagnostics, { requireUsageFlush: true });
      assert.equal(diagnostics.readback_final, 0);
      assert.equal(diagnostics.usage_flush_failed, true);
      const killedReport = {
        ...profile,
        scenario: "B02",
        candidate_sha: "a".repeat(40),
        connections: 1,
        usage: [{ socket: 1, ...sample1 }],
        geo_micros: 125,
        diagnostics,
      };
      assert.throws(() => callCost(killedReport), /budget_unverified/);
      const snapshot = sanitizeCallSnapshot(killedReport, "a".repeat(40));
      assert.equal(snapshot.diagnostics.usage_flush_failed, true);
      assert.equal(resolveObservedUsageMicros([snapshot]), 5594);
    }

    // 4c. SIGKILL while beforeFinal is pending.
    {
      const { proc, exited } = spawnPublisher(
        "() => { process.send({ flushing: true }); return new Promise(() => {}); }",
      );
      const diagnostics = {};
      watchReadback(proc, diagnostics);
      await once(proc, "message", { signal: t.signal });
      const flushing = new Promise((resolve, reject) => {
        const onMsg = (msg) => {
          if (msg?.flushing) {
            proc.off("message", onMsg);
            resolve();
          }
        };
        proc.on("message", onMsg);
        t.signal.addEventListener("abort", () => reject(t.signal.reason), {
          once: true,
        });
      });
      const collected = collectReadback(proc, diagnostics, {
        requireUsageFlush: true,
      });
      await flushing;
      proc.kill("SIGKILL");
      const [, signal] = await exited;
      assert.equal(signal, "SIGKILL");
      await collected;
      assert.equal(diagnostics.readback_final, 0);
      assert.equal(diagnostics.usage_flush_failed, true);
      const killedMidFlush = {
        ...profile,
        scenario: "B02",
        candidate_sha: "a".repeat(40),
        connections: 1,
        usage: [{ socket: 1, ...sample1 }],
        geo_micros: 125,
        diagnostics,
      };
      assert.throws(() => callCost(killedMidFlush), /budget_unverified/);
      const snapshot = sanitizeCallSnapshot(killedMidFlush, "a".repeat(40));
      assert.equal(snapshot.diagnostics.usage_flush_failed, true);
      assert.equal(resolveObservedUsageMicros([snapshot]), 5594);
    }

    // 5. Legacy receipts without usage_flush_failed remain priceable; flag=true blocks pricing.
    const legacyBase = {
      connections: 1,
      usage: [{ socket: 1, ...sample1 }],
      geo_micros: 125,
    };
    assert.equal(callCost(legacyBase).cost_micros, 5594);
    assert.equal(
      callCost({ ...legacyBase, diagnostics: { readback_final: 0 } })
        .cost_micros,
      5594,
    );
    assert.throws(
      () =>
        callCost({
          ...legacyBase,
          diagnostics: { readback_final: 0, usage_flush_failed: true },
        }),
      /budget_unverified/,
    );
  },
);

test("DEV-5 round-1 rework F1: B03 timing-only enforcement in policy, converse, and readChangedBooking", async () => {
  const slot9 = "2027-01-01T09:00:00+08:00";
  const slot10 = "2027-01-01T10:00:00+08:00";
  const windowEnd9 = "2027-01-01T09:30:00+08:00";
  const releasedAt = "2026-12-31T01:00:00.000Z";
  const validPayload = {
    bookingRef: "o1",
    expectedAggregateVersion: 4,
    changes: {
      timing: { mode: "scheduled", pickup_at: slot9, time_zone: "Asia/Taipei" },
    },
    qualificationScope: { resourceScopeId: "sc1", scopeVersion: 1 },
  };
  assert.equal(
    isB03TimingOnlyChangeProposal(validPayload, {
      orderId: "o1",
      expectedOrderVersion: 4,
      expectedPickupAt: slot9,
    }),
    true,
  );
  for (const bad of [
    {
      ...validPayload,
      changes: { ...validPayload.changes, passenger_count: 2 },
    },
    {
      ...validPayload,
      changes: { ...validPayload.changes, passenger_instructions: "call me" },
    },
    {
      ...validPayload,
      changes: { ...validPayload.changes, luggage_count: 1 },
    },
    {
      ...validPayload,
      changes: { ...validPayload.changes, pickup_location_ref: "loc2" },
    },
    { ...validPayload, bookingRef: "o2" },
    { ...validPayload, expectedAggregateVersion: 5 },
    {
      ...validPayload,
      changes: { timing: { mode: "scheduled", pickup_at: slot10 } },
    },
    { ...validPayload, changes: { timing: { mode: "on_demand" } } },
  ]) {
    assert.equal(
      isB03TimingOnlyChangeProposal(bad, {
        orderId: "o1",
        expectedOrderVersion: 4,
        expectedPickupAt: slot9,
      }),
      false,
    );
  }

  // converse refuses B03 confirmation when pinned proposal adds non-timing changes.
  const runB03Converse = async (proposalPayload, locRefs = []) => {
    const silence = Buffer.alloc(160, 0xff);
    const tone = Buffer.alloc(160, 0x10);
    const readback = Buffer.concat([tone, silence]);
    const report = {
      scenario: "B03",
      stage: "init",
      api: [],
      turns: [],
      diagnostics: {},
    };
    let marker = 1;
    let armed = null;
    let confirmed = false;
    const live = {
      ready: true,
      busy: false,
      completed: 0,
      mediaSession: "s1",
      channel: "ch1",
      connection: "conn1",
      prompts: [{ id: "p1", kind: "summary", spoken: true, spoken_from: 0 }],
      get readback() {
        return armed ? readback : null;
      },
      get armed() {
        return armed;
      },
    };
    const bridge = {
      ariServer: {
        core: {
          getMediaAudioSummary: () => ({ buffering_markers_count: marker }),
        },
      },
    };
    const rx = {
      count: 0,
      since: () => (rx.count > 0 ? readback : silence),
    };
    const queue = [];
    const timer = setInterval(() => {
      if (queue.length) queue.shift();
      if (report.turns.length === 1 && !armed) {
        armed = { session: "s1", confirmation: "c1", sequence: 1, generation: 1 };
        marker = 2;
        rx.count = 4;
      }
      if (report.turns.some((t) => t.branch === "confirm")) confirmed = true;
    }, 2);
    const clips = new Map(dev5Branches.map((b) => [b, [tone, silence]]));
    const store = {
      readSlot: async () =>
        armed
          ? {
              voice_session_id: "s1",
              session_version: 2,
              control_owner: "ai",
              dialog_state: "active",
              confirmation_state: "awaiting_answer",
              active_confirmation_id: "c1",
              confirmation_id: "c1",
              state: "awaiting_answer",
              armed_after_playback_seq: 1,
              playback_generation: 1,
              effect: "change_booking",
              timing: "scheduled",
              time_zone: "Asia/Taipei",
              pickup_at: slot9,
              order_version: 4,
              order_status: "driver_accepted",
              proposal_current: true,
              proposal_payload: validPayload,
            }
          : {
              voice_session_id: "s1",
              session_version: 1,
              control_owner: "ai",
              dialog_state: "active",
              confirmation_state: "absent",
              active_confirmation_id: null,
              order_version: 4,
              order_status: "driver_accepted",
            },
      capturePresentation: async () => ({
        callId: "call1",
        playbackId: "pb1",
        playbackGeneration: 1,
        playbackSequence: 1,
        armedAtInputEpoch: 0,
        proposal: {
          proposalId: "pid2",
          proposalRef: "p2",
          taskRef: "t2",
          proposalVersion: 1,
          payload: proposalPayload,
          payloadHash: "h2",
          policyVersion: "order-v4",
          readbackVersion: "v1",
          authoritativeReadback:
            "修改訂單 O 1：時間改為 1月1日上午9點。請問正確嗎？",
          expiresAt: new Date(Date.now() + 180_000).toISOString(),
          locationEvidenceRefs: locRefs,
        },
      }),
      publicState: (s) => s,
    };
    try {
      await converse({
        run: {},
        fixture: {},
        clips,
        bridge,
        live,
        report,
        rx,
        playback: { drained: true },
        queue,
        signal: AbortSignal.timeout(120),
        store,
        listen: () => ({ write() {}, finish: async () => "", stop() {} }),
        lifecycle: {
          orderId: "o1",
          orderVersion: 4,
          orderStatus: "driver_accepted",
          b03PickupAt: slot9,
        },
      });
    } catch {
      // Expected timeout when caller refuses to confirm or stops after capture.
    } finally {
      clearInterval(timer);
    }
    return { confirmed, report };
  };
  const extraPax = await runB03Converse({
    ...validPayload,
    changes: { ...validPayload.changes, passenger_count: 2 },
  });
  assert.equal(extraPax.confirmed, false);
  const extraNote = await runB03Converse({
    ...validPayload,
    changes: { ...validPayload.changes, passenger_instructions: "wait" },
  });
  assert.equal(extraNote.confirmed, false);
  const extraLoc = await runB03Converse(validPayload, ["loc-ref-1"]);
  assert.equal(extraLoc.confirmed, false);
  const wrongSlot = await runB03Converse({
    ...validPayload,
    changes: { timing: { mode: "scheduled", pickup_at: slot10 } },
  });
  assert.equal(wrongSlot.confirmed, false);
  const pureTiming = await runB03Converse(validPayload, []);
  assert.equal(pureTiming.confirmed, true);

  // readChangedBooking positive and negative cases
  const f1PolicyUpdatedAt = "2026-12-30T00:00:00.000Z";
  const f1ProductUpdatedAt = "2026-12-30T00:00:00.000Z";
  const f1ValidationRef = "22222222-2222-4222-8222-222222222222";
  const baseOrderRec = {
    orderId: "o1",
    status: "driver_accepted",
    orderSource: "phone",
    serviceBucket: "standard_taxi",
    createdAt: "2026-12-31T01:05:05.000Z",
    brandId: "b1",
    resourceScopeId: "sc1",
    aggregateVersion: 5,
    pickup: { address: "中山路100號", placeId: "audio-pickup", lat: 24.9, lng: 121.2, resolvedAt: "2026-12-31T01:05:10.000Z" },
    dropoff: { address: "中央路20號", placeId: "audio-dropoff", lat: 24.95, lng: 121.25, resolvedAt: "2026-12-31T01:05:10.000Z" },
    passenger: { name: "Voice Caller", phone: "+886900000000" },
    operatingUnitId: null,
    tenantId: null,
    luggageCount: 0,
    notes: null,
    runtimeProfileCode: "ordinary_taxi",
    serviceProductCode: "taxi_reservation",
    timingMode: "scheduled",
    dispatchSemantics: "reservation",
    reservationWindowStart: slot9,
    reservationWindowEnd: windowEnd9,
    reservationHoldStatus: "released",
    reservationHoldId: "hold-1",
    reservationHoldExpiresAt: releasedAt,
    modifiableUntil: null,
    cancelableUntil: null,
    bookingQualification: {
      runtimeProfileCode: "ordinary_taxi",
      serviceProductCode: "taxi_reservation",
      timingMode: "scheduled",
      timeZone: "Asia/Taipei",
      resourceScopeId: "sc1",
      scopeVersion: 1,
      requestedAt: slot9,
      validatedAt: "2026-12-31T01:05:10.005Z",
      validUntil: "2026-12-31T01:07:10.000Z",
      pickup: {
        operationalStatus: "eligible",
        resolutionVersion: "google:2026-12-31T01:05:10.000Z",
        validUntil: "2026-12-31T01:07:10.000Z",
        address: { address: "中山路100號", placeId: "audio-pickup", lat: 24.9, lng: 121.2, resolvedAt: "2026-12-31T01:05:10.000Z" },
      },
      dropoff: {
        operationalStatus: "eligible",
        resolutionVersion: "google:2026-12-31T01:05:10.000Z",
        validUntil: "2026-12-31T01:07:10.000Z",
        address: { address: "中央路20號", placeId: "audio-dropoff", lat: 24.95, lng: 121.25, resolvedAt: "2026-12-31T01:05:10.000Z" },
      },
      serviceArea: {
        decision: "serviceable",
        serviceProductType: "taxi_reservation",
        serviceAreaCodes: ["TY"],
        evaluatedAt: "2026-12-31T01:05:10.002Z",
        stops: [
          {
            kind: "pickup",
            decision: "serviceable",
            location: { lat: 24.9, lng: 121.2 },
            serviceAreaCodes: ["TY"],
          },
          {
            kind: "dropoff",
            decision: "serviceable",
            location: { lat: 24.95, lng: 121.25 },
            serviceAreaCodes: ["TY"],
          },
        ],
      },
    },
    bookingRequirements: {
      passengerCount: 1,
      luggageCount: 0,
      luggageSize: "standard",
      requiredCapabilities: [],
      bookerContact: { name: "Voice Caller", phone: "+886900000000" },
      passengerContact: { name: "Voice Caller", phone: "+886900000000" },
      driverContactRole: "passenger",
      policyVersion: `voice-v1:1:${f1PolicyUpdatedAt}:${f1ProductUpdatedAt}`,
      validationReference: f1ValidationRef,
    },
  };
  const previousOrder = db.extractOrderImmutableSnapshot({
    ...baseOrderRec,
    bookingRequirements: {
      ...baseOrderRec.bookingRequirements,
      validationReference: "11111111-1111-4111-8111-111111111111",
    },
  });
  const runChangeRead = (proposalPayload, orderRec, opts = {}) => {
    const jobRow = {
      dispatch_job_id: opts.jobId ?? "j1",
      order_id: opts.jobOrderId ?? "o1",
      status: opts.jobStatus ?? "assigned",
      record: {
        dispatchJobId: opts.jobRecordId ?? opts.jobId ?? "j1",
        orderId: opts.jobRecordOrderId ?? opts.jobOrderId ?? "o1",
        status: opts.jobRecordStatus ?? opts.jobStatus ?? "assigned",
      },
    };
    const assignmentRecord = {
      assignmentId: opts.assignmentRecordId ?? opts.assignmentId ?? "a1",
      dispatchJobId: opts.assignmentRecordJobId ?? opts.assignmentJobId ?? "j1",
      orderId: opts.assignmentRecordOrderId ?? "o1",
      taskId: opts.assignmentRecordTaskId ?? opts.assignmentTaskId ?? "t1",
      driverId: opts.assignmentDriverId ?? "d1",
      vehicleId: opts.assignmentVehicleId ?? "v1",
      status: opts.assignmentRecordStatus ?? opts.assignmentStatus ?? "accepted",
      createdAt: releasedAt,
      serviceProductCode:
        opts.assignmentProductCode ?? orderRec.serviceProductCode,
      bookingQualification: opts.assignmentQualification ?? {
        ...orderRec.bookingQualification,
        requestedAt: opts.dispatchPickupAt ?? slot9,
      },
      ...(opts.omitAssignmentRequirements
        ? {}
        : {
            bookingRequirements:
              opts.assignmentRequirements ?? orderRec.bookingRequirements,
          }),
    };
    const assignmentRow = {
      assignment_id: opts.assignmentId ?? "a1",
      dispatch_job_id: opts.assignmentJobId ?? "j1",
      order_id: opts.assignmentOrderId ?? "o1",
      task_id: opts.assignmentTaskId ?? "t1",
      status: opts.assignmentStatus ?? "accepted",
      record: assignmentRecord,
    };
    const taskRecord = {
      taskId: opts.taskRecordId ?? opts.taskId ?? "t1",
      orderId: opts.taskRecordOrderId ?? "o1",
      assignmentId: opts.taskRecordAssignmentId ?? opts.taskAssignmentId ?? "a1",
      dispatchJobId: opts.taskRecordJobId ?? opts.taskJobId ?? "j1",
      driverId: opts.taskDriverId ?? "d1",
      vehicleId: opts.taskVehicleId ?? "v1",
      status: opts.taskRecordStatus ?? opts.taskStatus ?? "accepted",
      serviceProductCode: opts.taskProductCode ?? orderRec.serviceProductCode,
      bookingQualification: opts.taskQualification ?? {
        ...orderRec.bookingQualification,
        requestedAt: opts.dispatchPickupAt ?? slot9,
      },
      ...(opts.omitTaskRequirements
        ? {}
        : {
            bookingRequirements:
              opts.taskRequirements ?? orderRec.bookingRequirements,
          }),
    };
    const taskRow = {
      task_id: opts.taskId ?? "t1",
      order_id: opts.taskOrderId ?? "o1",
      assignment_id: opts.taskAssignmentId ?? "a1",
      dispatch_job_id: opts.taskJobId ?? "j1",
      status: opts.taskStatus ?? "accepted",
      record: taskRecord,
    };
    const mkTx = () => ({
      query: async (sql) => {
        if (sql.includes("SET TRANSACTION")) return { rows: [] };
        if (sql.includes("JOIN voice.resource_scope r ON"))
          return {
            rows: [
              {
                scope_id: "sc1",
                brand_id: "b1",
                operating_unit_id: null,
                runtime_mapping: {},
                scope_updated_at: "2026-12-30T00:00:00.000Z",
              },
            ],
          };
        if (sql.includes("FROM voice.identity_grant"))
          return {
            rows: [
              {
                grant_id: "gid1",
                grant_ref: "g1",
                verified_method: "sms_otp",
                account_verified: true,
                allowed_resource_refs: ["o1"],
                created_at: "2026-12-31T00:00:00.000Z",
                expires_at: new Date(Date.now() + 3_600_000).toISOString(),
                revoked_at: null,
              },
            ],
          };
        if (sql.includes("SELECT status, payload FROM voice.proposal"))
          return { rows: [{ status: opts.oldStatus ?? "consumed", payload: { passengerCount: 1 } }] };
        if (sql.includes("FROM voice.proposal WHERE proposal_ref"))
          return {
            rows: [
              {
                proposal_id: "pid2",
                proposal_ref: "p2",
                voice_session_id: "s1",
                intent_id: "i2",
                task_ref: "t2",
                operation_ref: "op2",
                proposal_version: 1,
                effect: "change_booking",
                confirmation_purpose: "change_booking",
                status: "consumed",
                payload: proposalPayload,
                payload_hash: "h2",
                policy_version: opts.proposalPolicyVersion ?? "order-v4",
                identity_grant_ref: opts.proposalGrantRef === undefined ? "g1" : opts.proposalGrantRef,
                location_evidence_refs: [],
                amount_minor: null,
                currency: null,
                amount_basis: null,
                readback_version: "v1",
                authoritative_readback:
                  "修改訂單 O 1：時間改為 1月1日上午9點。請問正確嗎？",
                created_at: "2026-12-31T01:03:00.000Z",
                expires_at: "2026-12-31T01:08:00.000Z",
              },
            ],
          };
        if (sql.includes("FROM ops.phase1_service_products"))
          return { rows: [{ record: { updatedAt: f1ProductUpdatedAt } }] };
        if (sql.includes("FROM ops.runtime_profile_service_product_policies"))
          return { rows: [{ record: { updatedAt: f1PolicyUpdatedAt } }] };
        if (sql.includes("FROM voice.confirmation"))
          return {
            rows: [
              {
                confirmation_id: "c1",
                voice_session_id: "s1",
                intent_id: "i2",
                proposal_id: "pid2",
                action: opts.confAction ?? "change_booking",
                confirmation_purpose: opts.confPurpose ?? "change_booking",
                confirmation_method: "speech_llm",
                snapshot_hash: "h2",
                state: "consumed",
                decision: "confirm",
                created_at: "2026-12-31T01:04:00.000Z",
                expires_at: "2026-12-31T01:07:00.000Z",
                confirmed_at:
                  opts.confConfirmedAt === undefined
                    ? "2026-12-31T01:05:00.000Z"
                    : opts.confConfirmedAt,
                readback_playback_id: "pb1",
                playback_generation: 1,
                armed_after_playback_seq: 2,
                source_utterance_refs: ["u1"],
                evidence: {
                  proposalRef: "p2",
                  proposalVersion: 1,
                  effect: "change_booking",
                  readbackVersion: "v1",
                  authoritativeReadback:
                    "修改訂單 O 1：時間改為 1月1日上午9點。請問正確嗎？",
                  armedAtInputEpoch: 0,
                },
              },
            ],
          };
        if (sql.includes("FROM voice.intent"))
          return {
            rows: opts.intentRows ?? [
              {
                intent_id: "i2",
                voice_session_id: "s1",
                task_ref: opts.intentTaskRef ?? "t2",
                operation_ref: opts.intentOperationRef ?? "op2",
                action: opts.intentAction ?? "change_booking",
                effect: opts.intentEffect ?? "change_booking",
                target_resource_type: opts.intentTargetType ?? "order",
                target_resource_ref: opts.intentTargetRef ?? "o1",
                bound_order_id: opts.intentBoundOrderId ?? "o1",
                intent_status: "committed",
                receipt_status: null,
                receipt_order_id: null,
              },
            ],
          };
        if (sql.includes("FROM ops.phase1_owned_orders"))
          return {
            rows: [
              {
                order_id: "o1",
                status: "driver_accepted",
                aggregate_version: opts.orderAggregateVersionCol ?? Number(orderRec.aggregateVersion ?? 5),
                order_source: orderRec.orderSource ?? "phone",
                service_bucket: orderRec.serviceBucket ?? "standard_taxi",
                created_at: orderRec.createdAt ?? "2026-12-31T01:05:05.000Z",
                timing_mode: opts.orderTimingModeCol ?? orderRec.timingMode,
                dispatch_semantics: opts.orderDispatchSemanticsCol ?? orderRec.dispatchSemantics,
                service_product_code: opts.orderServiceProductCodeCol ?? orderRec.serviceProductCode,
                runtime_profile_code: opts.orderRuntimeProfileCodeCol ?? orderRec.runtimeProfileCode,
                record: orderRec,
                receipt_brand_id: "b1",
              },
            ],
          };
        if (sql.includes("FROM ops.phase1_dispatch_jobs"))
          return { rows: opts.jobs ?? [jobRow] };
        if (sql.includes("FROM ops.phase1_dispatch_assignments"))
          return { rows: opts.assignments ?? [assignmentRow] };
        if (sql.includes("FROM ops.phase1_driver_tasks"))
          return { rows: opts.tasks ?? [taskRow] };
        if (sql.includes("FROM ops.dispatch_resource_reservations"))
          return {
            rows: opts.reservations ?? [
              {
                reservation_id: "r1",
                resource_type: "driver",
                resource_id: "d1",
                order_id: "o1",
                assignment_id: "a1",
                reservation_group_id: "rg1",
                status: "occupied",
              },
              {
                reservation_id: "r2",
                resource_type: "vehicle",
                resource_id: "v1",
                order_id: "o1",
                assignment_id: "a1",
                reservation_group_id: "rg1",
                status: "occupied",
              },
            ],
          };
        return { rows: [] };
      },
    });
    return db.readChangedBooking(
      { database: { withTransaction: async (fn) => fn(mkTx()) } },
      { brandId: "b1", scopeId: "sc1", areaCode: "TY" },
      {
        slot: {
          voice_session_id: "s1",
          confirmation_id: "c1",
          proposal_ref: "p2",
          intent_id: "i2",
        },
        previousOrderId: "o1",
        previousOrderVersion: 4,
        previousProposalRef: "p1",
        previousHold: opts.previousHold ?? {
          holdId: "hold-1",
          holdExpiresAt: releasedAt,
        },
        previousOrder: opts.omitPreviousOrder ? undefined : previousOrder,
        previousDispatch: opts.omitPreviousDispatch
          ? null
          : (opts.previousDispatch ?? {
              jobId: "j1",
              assignmentId: "a1",
              taskId: "t1",
            }),
        expectedPickupAt: slot9,
        dispatchExpectation: "immediate_offer",
        requireCrossCallGrant: true,
      },
    );
  };
  const okChange = await runChangeRead(validPayload, baseOrderRec);
  assert.equal(okChange.orderVersion, 5);
  assert.equal(okChange.holdId, "hold-1");
  assert.equal(okChange.summary.timing_only_change, true);
  assert.deepEqual(okChange.summary.change_keys, ["timing"]);
  assert.equal(okChange.summary.location_evidence_count, 0);
  assert.equal(okChange.summary.previous_proposal_consumed, true);
  assert.equal(okChange.summary.immutable_fields_unchanged, true);
  assert.equal(okChange.summary.hold_id_unchanged, true);
  assert.equal(okChange.summary.hold_expires_unchanged, true);
  assert.equal(okChange.summary.hold_expires_matches_release, true);
  assert.match(okChange.summary.hold_id_sha256, /^[a-f0-9]{64}$/);
  assert.match(okChange.summary.hold_expires_at_sha256, /^[a-f0-9]{64}$/);
  assert.match(okChange.summary.assignment_created_at_sha256, /^[a-f0-9]{64}$/);
  assert.match(okChange.summary.order_immutable_sha256, /^[a-f0-9]{64}$/);
  assert.notEqual(
    okChange.summary.order_immutable_sha256,
    okChange.summary.previous_order_immutable_sha256,
  );
  assert.doesNotMatch(formatSafeStructuredLog(okChange.summary), /\p{Script=Han}/u);
  await assert.rejects(
    runChangeRead(
      { ...validPayload, changes: { ...validPayload.changes, passenger_count: 2 } },
      baseOrderRec,
    ),
    /change_not_timing_only/,
  );
  await assert.rejects(
    runChangeRead(
      { ...validPayload, changes: { ...validPayload.changes, passenger_instructions: "x" } },
      baseOrderRec,
    ),
    /change_not_timing_only/,
  );
  await assert.rejects(
    runChangeRead(validPayload, {
      ...baseOrderRec,
      bookingRequirements: { ...baseOrderRec.bookingRequirements, passengerCount: 2 },
    }),
    /change_mutated_non_timing_field/,
  );
  await assert.rejects(
    runChangeRead(
      validPayload,
      {
        ...baseOrderRec,
        bookingRequirements: { ...baseOrderRec.bookingRequirements, passengerCount: 2 },
      },
      { omitPreviousOrder: true },
    ),
    /change_mutated_non_timing_field/,
  );
  await assert.rejects(
    runChangeRead(validPayload, { ...baseOrderRec, notes: "unexpected" }),
    /change_mutated_non_timing_field/,
  );
  await assert.rejects(
    runChangeRead(validPayload, { ...baseOrderRec, aggregateVersion: 6 }),
    /change_booking_mismatch/,
  );
  await assert.rejects(
    runChangeRead(validPayload, { ...baseOrderRec, reservationHoldId: "hold-2" }),
    /reservation_hold_id_changed/,
  );
  await assert.rejects(
    runChangeRead(validPayload, {
      ...baseOrderRec,
      reservationHoldExpiresAt: "2099-01-01T00:00:00Z",
    }),
    /reservation_hold_expiry_changed/,
  );
  // Round-7 F2/F3/F4 on B03 readChangedBooking
  for (const [label, opts, errRe] of [
    ["B03 task.driverId mismatch", { taskDriverId: "other-driver" }, /dispatch_link/],
    ["B03 task.vehicleId mismatch", { taskVehicleId: "other-vehicle" }, /dispatch_link/],
    ["B03 driver res held", { reservations: [{ reservation_id: "r1", resource_type: "driver", resource_id: "d1", order_id: "o1", assignment_id: "a1", reservation_group_id: "rg1", status: "held" }, { reservation_id: "r2", resource_type: "vehicle", resource_id: "v1", order_id: "o1", assignment_id: "a1", reservation_group_id: "rg1", status: "occupied" }] }, /dispatch_link/],
    ["B03 grant_unrelated", { proposalGrantRef: "grant_unrelated" }, /missing_identity_grant/],
    ["B03 null grant", { proposalGrantRef: null }, /missing_identity_grant/],
    ["B03 sql timing_mode", { orderTimingModeCol: "on_demand" }, /change_booking_mismatch/],
    ["B03 sql dispatch_semantics", { orderDispatchSemanticsCol: "immediate" }, /change_booking_mismatch/],
    ["B03 sql service_product_code", { orderServiceProductCodeCol: "taxi_realtime" }, /change_booking_mismatch/],
    ["B03 sql runtime_profile_code", { orderRuntimeProfileCodeCol: "business_dispatch" }, /change_booking_mismatch/],
    ["B03 sql aggregate_version", { orderAggregateVersionCol: 4 }, /change_booking_mismatch/],
  ]) {
    await assert.rejects(runChangeRead(validPayload, baseOrderRec, opts), errRe, label);
  }
  await assert.rejects(
    runChangeRead(validPayload, baseOrderRec, { oldStatus: "prepared" }),
    /proposal_state_mismatch/,
  );
  await assert.rejects(
    runChangeRead(validPayload, baseOrderRec, { dispatchPickupAt: slot10 }),
    /dispatch_qualification_stale/,
  );
  // Codex PR #5014 Finding 3 counterexamples
  for (const [label, opts, errRe] of [
    ["task wrong product", { taskProductCode: "taxi_realtime" }, /dispatch_qualification_stale/],
    ["assignment wrong product", { assignmentProductCode: "taxi_realtime" }, /dispatch_qualification_stale/],
    ["task missing bookingRequirements", { omitTaskRequirements: true }, /dispatch_qualification_stale/],
    ["assignment missing bookingRequirements", { omitAssignmentRequirements: true }, /dispatch_qualification_stale/],
    ["task stale serviceArea", { taskQualification: { ...baseOrderRec.bookingQualification, serviceArea: { serviceAreaCodes: ["TP"] } } }, /dispatch_qualification_stale/],
    ["task wrong assignment_id", { taskAssignmentId: "other" }, /dispatch_link/],
    ["assignment wrong task_id", { assignmentTaskId: "other" }, /dispatch_link/],
    ["job closed", { jobStatus: "closed" }, /dispatch_link/],
    ["assignment not accepted", { assignmentStatus: "assigned" }, /dispatch_link/],
    ["task not accepted", { taskStatus: "pending_acceptance" }, /dispatch_link/],
    ["swapped job_id", { jobId: "j2" }, /dispatch_link/],
    ["swapped assignment_id", { assignmentId: "a2" }, /dispatch_link/],
    ["swapped task_id", { taskId: "t2" }, /dispatch_link/],
    ["missing previousDispatch", { omitPreviousDispatch: true }, /missing_dispatch_baseline/],
    ["task.record.status=cancelled", { taskRecordStatus: "cancelled" }, /dispatch_link/],
    ["assignment.record.status=cancelled", { assignmentRecordStatus: "cancelled" }, /dispatch_link/],
    ["job.record.status=closed", { jobRecordStatus: "closed" }, /dispatch_link/],
    ["task.record.assignmentId=other", { taskRecordAssignmentId: "other" }, /dispatch_link/],
  ]) {
    await assert.rejects(runChangeRead(validPayload, baseOrderRec, opts), errRe, label);
  }
  await assert.rejects(
    runChangeRead(validPayload, { ...baseOrderRec, status: "cancelled" }),
    /change_booking_mismatch/,
    "order.record.status=cancelled",
  );
  await assert.rejects(
    runChangeRead(validPayload, { ...baseOrderRec, orderId: "o2" }),
    /change_booking_mismatch/,
    "order.record.orderId=o2",
  );
  // Codex PR #5014 round-4 Finding 3 counterexamples: order, assignment, and task
  // ALL share the mutated bookingQualification while top-level fields remain taxi_reservation.
  for (const [label, qualPatch, recPatch = {}] of [
    ["qual serviceProductCode=taxi_realtime", { serviceProductCode: "taxi_realtime" }],
    ["qual timingMode=on_demand", { timingMode: "on_demand" }],
    ["qual timeZone=UTC", { timeZone: "UTC" }],
    ["qual resourceScopeId=other-scope", { resourceScopeId: "other-scope" }],
    ["qual runtimeProfileCode=wheelchair_taxi", { runtimeProfileCode: "wheelchair_taxi" }],
    ["qual serviceProductType=taxi_realtime", { serviceArea: { ...baseOrderRec.bookingQualification.serviceArea, serviceProductType: "taxi_realtime" } }],
    ["qual serviceAreaCodes=[OTHER]", { serviceArea: { ...baseOrderRec.bookingQualification.serviceArea, serviceAreaCodes: ["OTHER"] } }],
    ["qual serviceArea.decision=not_serviceable", { serviceArea: { ...baseOrderRec.bookingQualification.serviceArea, decision: "not_serviceable" } }],
    ["qual stop0.decision=manual_review", { serviceArea: { ...baseOrderRec.bookingQualification.serviceArea, stops: [{ ...baseOrderRec.bookingQualification.serviceArea.stops[0], decision: "manual_review" }, baseOrderRec.bookingQualification.serviceArea.stops[1]] } }],
    ["qual serviceArea.stops empty", { serviceArea: { ...baseOrderRec.bookingQualification.serviceArea, stops: [] } }],
    ["qual stop0 lat shifted", { serviceArea: { ...baseOrderRec.bookingQualification.serviceArea, stops: [{ ...baseOrderRec.bookingQualification.serviceArea.stops[0], location: { lat: 24.91, lng: 121.2 } }, baseOrderRec.bookingQualification.serviceArea.stops[1]] } }],
    ["qual stop0 kind swapped", { serviceArea: { ...baseOrderRec.bookingQualification.serviceArea, stops: [{ ...baseOrderRec.bookingQualification.serviceArea.stops[0], kind: "dropoff" }, baseOrderRec.bookingQualification.serviceArea.stops[1]] } }],
    ["qual stop0 serviceAreaCodes=[OTHER]", { serviceArea: { ...baseOrderRec.bookingQualification.serviceArea, stops: [{ ...baseOrderRec.bookingQualification.serviceArea.stops[0], serviceAreaCodes: ["OTHER"] }, baseOrderRec.bookingQualification.serviceArea.stops[1]] } }],
    ["qual scopeVersion=2 vs proposal 1", { scopeVersion: 2 }],
    ["qual pickup operationalStatus=ineligible", { pickup: { ...baseOrderRec.bookingQualification.pickup, operationalStatus: "ineligible" } }],
    ["shifted reservationWindowEnd", {}, { reservationWindowEnd: "2026-12-27T10:00:00+08:00" }],
  ]) {
    const mutatedQual = { ...baseOrderRec.bookingQualification, ...qualPatch };
    const mutatedRec = {
      ...baseOrderRec,
      ...recPatch,
      bookingQualification: mutatedQual,
    };
    for (const omitPreviousOrder of [false, true]) {
      await assert.rejects(
        runChangeRead(validPayload, mutatedRec, {
          omitPreviousOrder,
          assignmentQualification: mutatedQual,
          taskQualification: mutatedQual,
        }),
        /change_booking_mismatch/,
        `${label} (omitPreviousOrder=${omitPreviousOrder})`,
      );
    }
  }
  // Codex PR #5014 round-5 Finding 3: wrong policyVersion, validationReference, and proposal policy_version.
  for (const [label, reqPatch] of [
    ["wrong policyVersion", { policyVersion: "voice-v1:1:wrong:wrong" }],
    ["non-uuid validationReference", { validationReference: "not-a-uuid" }],
    ["validationReference equals new proposal ref", { validationReference: "p2" }],
  ]) {
    const mutatedReq = { ...baseOrderRec.bookingRequirements, ...reqPatch };
    await assert.rejects(
      runChangeRead(
        validPayload,
        { ...baseOrderRec, bookingRequirements: mutatedReq },
        { assignmentRequirements: mutatedReq, taskRequirements: mutatedReq },
      ),
      /change_booking_mismatch/,
      label,
    );
  }
  await assert.rejects(
    runChangeRead(validPayload, baseOrderRec, { proposalPolicyVersion: "order-v99" }),
    /proposal_state_mismatch/,
  );
  assert.equal(okChange.summary.dispatch_resources_linked, true);
  assert.equal(okChange.summary.job_status, "assigned");
  assert.equal(okChange.summary.assignment_status, "accepted");
  assert.equal(okChange.summary.task_status, "accepted");
  assert.match(okChange.summary.job_sha256, /^[a-f0-9]{64}$/);
  assert.match(okChange.summary.assignment_sha256, /^[a-f0-9]{64}$/);
  assert.match(okChange.summary.task_sha256, /^[a-f0-9]{64}$/);
});

test("DEV-5 round-1 rework F2: settle uses single REPEATABLE READ READ ONLY snapshot and readScheduledBooking verifies presentation/qualification/order", async () => {
  const slot630 = "2027-01-01T06:30:00+08:00";
  const windowEnd = "2027-01-01T07:00:00+08:00";
  const releasedAt = "2026-12-31T01:00:00.000Z";
  const validationRef = "11111111-1111-4111-8111-111111111111";
  const policyUpdatedAt = "2026-12-30T00:00:00.000Z";
  const productUpdatedAt = "2026-12-30T00:00:00.000Z";
  const pickupObj = {
    locationRef: "loc-p",
    operationalStatus: "eligible",
    resolutionVersion: "google:2026-12-31T00:59:45.000Z",
    validUntil: "2026-12-31T01:01:45.000Z",
    address: { address: "中山路100號", placeId: "audio-pickup", lat: 24.9, lng: 121.2, resolvedAt: "2026-12-31T00:59:45.000Z" },
  };
  const dropoffObj = {
    locationRef: "loc-d",
    operationalStatus: "eligible",
    resolutionVersion: "google:2026-12-31T00:59:45.000Z",
    validUntil: "2026-12-31T01:01:45.000Z",
    address: { address: "中央路20號", placeId: "audio-dropoff", lat: 24.95, lng: 121.25, resolvedAt: "2026-12-31T00:59:45.000Z" },
  };
  const proposalPayload = {
    timing: { mode: "scheduled", pickup_at: slot630, time_zone: "Asia/Taipei" },
    passengerCount: 1,
    luggageCount: 0,
    luggageSize: "standard",
    requiredCapabilities: [],
    pickupLocation: pickupObj,
    dropoffLocation: dropoffObj,
    qualificationScope: { resourceScopeId: "sc1", scopeVersion: 1 },
  };
  const presentation = {
    callId: "call1",
    principalId: "worker-1",
    playbackId: "pb1",
    playbackGeneration: 1,
    playbackSequence: 2,
    armedAtInputEpoch: 0,
    sourceUtteranceRefs: ["u1"],
    catalog: {
      runtimePolicyUpdatedAt: policyUpdatedAt,
      serviceProductUpdatedAt: productUpdatedAt,
    },
    proposal: {
      proposalId: "pid1",
      taskRef: "task1",
      proposalVersion: 1,
      payload: proposalPayload,
      payloadHash: "ph1",
      policyVersion: "scope-v1",
      readbackVersion: "v1",
      authoritativeReadback:
        "預約1月1日上午6點30分，上車 中山路100號，下車 中央路20號，乘客 1 位。請問正確嗎？",
    },
  };
  const hangup = {
    voiceSessionId: "s1",
    pbxCarrierLegId: "leg1",
    endedAt: releasedAt,
    endMs: 1000,
  };
  const recordingId = createHash("sha256")
    .update(JSON.stringify([hangup.voiceSessionId, hangup.pbxCarrierLegId]))
    .digest("hex");
  const qualification = {
    resourceScopeId: "sc1",
    scopeVersion: 1,
    timeZone: "Asia/Taipei",
    runtimeProfileCode: "ordinary_taxi",
    serviceProductCode: "taxi_reservation",
    timingMode: "scheduled",
    requestedAt: slot630,
    validatedAt: "2026-12-31T00:59:58.000Z",
    validUntil: "2026-12-31T01:01:45.000Z",
    pickup: pickupObj,
    dropoff: dropoffObj,
    serviceArea: {
      decision: "serviceable",
      serviceProductType: "taxi_reservation",
      serviceAreaCodes: ["TY"],
      evaluatedAt: "2026-12-31T00:59:57.000Z",
      stops: [
        { kind: "pickup", decision: "serviceable", location: { lat: 24.9, lng: 121.2 }, serviceAreaCodes: ["TY"] },
        { kind: "dropoff", decision: "serviceable", location: { lat: 24.95, lng: 121.25 }, serviceAreaCodes: ["TY"] },
      ],
    },
  };
  const requirements = {
    passengerCount: 1,
    luggageCount: 0,
    luggageSize: "standard",
    requiredCapabilities: [],
    driverContactRole: "passenger",
    bookerContact: { name: "Voice Caller", phone: "+886900000000" },
    passengerContact: { name: "Voice Caller", phone: "+886900000000" },
    policyVersion: `voice-v1:1:${policyUpdatedAt}:${productUpdatedAt}`,
    validationReference: validationRef,
  };
  const baseOrderRec = {
    orderId: "o1",
    status: "assigned",
    orderSource: "phone",
    serviceBucket: "standard_taxi",
    callId: "call1",
    voiceIntentId: "i1",
    customerConfirmationId: "c1",
    brandId: "b1",
    resourceScopeId: "sc1",
    operatingUnitId: null,
    tenantId: null,
    aggregateVersion: 3,
    bookingActor: { type: "voice_agent", voiceSessionId: "s1", principalId: "worker-1" },
    timingMode: "scheduled",
    dispatchSemantics: "reservation",
    serviceProductCode: "taxi_reservation",
    runtimeProfileCode: "ordinary_taxi",
    reservationWindowStart: slot630,
    reservationWindowEnd: windowEnd,
    reservationHoldStatus: "released",
    reservationHoldId: "hold-1",
    reservationHoldExpiresAt: releasedAt,
    modifiableUntil: null,
    cancelableUntil: null,
    recordingId,
    recordingEvidenceRef: "manifest-1",
    pickup: pickupObj.address,
    dropoff: dropoffObj.address,
    passenger: requirements.passengerContact,
    luggageCount: 0,
    notes: null,
    bookingQualification: qualification,
    bookingRequirements: requirements,
    createdAt: "2026-12-31T00:59:55.000Z",
  };
  const runScheduled = (overrides = {}) => {
    const orderRec = overrides.orderRec ?? baseOrderRec;
    const proposalRow = overrides.proposalRow ?? {
      proposal_id: "pid1",
      proposal_ref: "p1",
      voice_session_id: "s1",
      intent_id: "i1",
      task_ref: "task1",
      operation_ref: "op1",
      proposal_version: 1,
      effect: "create_booking",
      confirmation_purpose: "create_booking",
      status: "consumed",
      payload: proposalPayload,
      payload_hash: "ph1",
      policy_version: "scope-v1",
      location_evidence_refs: ["loc-p", "loc-d"],
      amount_minor: null,
      currency: null,
      amount_basis: null,
      readback_version: "v1",
      authoritative_readback:
        "預約1月1日上午6點30分，上車 中山路100號，下車 中央路20號，乘客 1 位。請問正確嗎？",
      created_at: "2026-12-31T00:58:00.000Z",
      expires_at: "2026-12-31T01:05:00.000Z",
    };
    const mkTx = () => ({
      query: async (sql) => {
        if (sql.includes("SET TRANSACTION")) return { rows: [] };
        if (sql.includes("JOIN voice.resource_scope r ON"))
          return {
            rows: [
              {
                scope_id: "sc1",
                brand_id: "b1",
                operating_unit_id: null,
                runtime_mapping: {},
                scope_updated_at: "2026-12-30T00:00:00.000Z",
              },
            ],
          };
        if (sql.includes("FROM voice.session s") && !sql.includes("JOIN voice.resource_scope r ON"))
          return {
            rows: [
              {
                voice_session_id: "s1",
                call_id: "call1",
                input_epoch: 0,
                dialog_state: "closed",
                media_state: "closed",
                control_owner: "ai",
                confirmation_state: "consumed",
                session_version: 3,
                caller_present: true,
                handoff_queued: false,
                active_confirmation_id: null,
                confirmation_id: "c1",
                state: "consumed",
                decision: "confirm",
                armed_after_playback_seq: "2",
                playback_generation: 1,
                readback_playback_id: "pb1",
                proposal_id: "pid1",
                confirmation_purpose: "create_booking",
                effect: "create_booking",
                timing: "scheduled",
                pickup_at: slot630,
                route_matches: true,
                intent_id: "i1",
                proposal_ref: "p1",
                operation_ref: "op1",
                proposal_status: "consumed",
                proposal_current: true,
                proposal_payload: proposalPayload,
                receipt_status: "succeeded",
                order_id: "o1",
                order_status: "assigned",
                order_aggregate_version: 3,
                order_timing_mode: "scheduled",
                order_dispatch_semantics: "reservation",
                order_service_product_code: "taxi_reservation",
                order_runtime_profile_code: "ordinary_taxi",
                order_record: orderRec,
                work_status: "completed",
                job_id: "j1",
              },
            ],
          };
        if (sql.includes("FROM ops.phase1_service_products"))
          return { rows: [{ record: { updatedAt: productUpdatedAt } }] };
        if (sql.includes("FROM ops.runtime_profile_service_product_policies"))
          return { rows: [{ record: { updatedAt: policyUpdatedAt } }] };
        if (sql.includes("FROM voice.proposal")) return { rows: [proposalRow] };
        if (sql.includes("FROM voice.confirmation"))
          return {
            rows: [
              {
                confirmation_id: "c1",
                voice_session_id: "s1",
                intent_id: "i1",
                proposal_id: "pid1",
                action: "create_booking",
                confirmation_purpose: "create_booking",
                confirmation_method: "speech_llm",
                snapshot_hash: "ph1",
                state: "consumed",
                decision: "confirm",
                created_at: "2026-12-31T00:59:00.000Z",
                expires_at: "2026-12-31T01:02:00.000Z",
                confirmed_at: "2026-12-31T00:59:50.000Z",
                readback_playback_id: "pb1",
                playback_generation: 1,
                armed_after_playback_seq: 2,
                source_utterance_refs: ["u1"],
                evidence: {
                  proposalRef: proposalRow.proposal_ref,
                  proposalVersion: Number(proposalRow.proposal_version),
                  effect: proposalRow.effect,
                  readbackVersion: proposalRow.readback_version,
                  authoritativeReadback: proposalRow.authoritative_readback,
                  armedAtInputEpoch: 0,
                },
              },
            ],
          };
        if (sql.includes("FROM voice.intent"))
          return {
            rows: [
              {
                intent_id: "i1",
                status: "committed",
                action: "create_owned_order",
                effect: "create_booking",
                operation_ref: "op1",
                task_ref: "task1",
                bound_order_id: "o1",
                target_resource_ref: "o1",
              },
            ],
          };
        if (sql.includes("FROM voice.command_receipt") && !sql.includes("FROM ops.phase1_owned_orders"))
          return { rows: [{ status: "succeeded", order_id: "o1", call_id: "call1" }] };
        if (sql.includes("FROM crm.phase1_call_sessions"))
          return { rows: [{ caller_phone: "+886900000000" }] };
        if (sql.includes("FROM ops.phase1_owned_orders"))
          return {
            rows: [
              {
                order_id: "o1",
                status: "assigned",
                aggregate_version: overrides.orderAggregateVersionCol ?? Number(orderRec.aggregateVersion ?? 3),
                order_source: orderRec.orderSource ?? "phone",
                service_bucket: orderRec.serviceBucket ?? "standard_taxi",
                created_at: orderRec.createdAt ?? "2026-12-31T00:59:55.000Z",
                timing_mode: overrides.orderTimingModeCol ?? orderRec.timingMode,
                dispatch_semantics: overrides.orderDispatchSemanticsCol ?? orderRec.dispatchSemantics,
                service_product_code: overrides.orderServiceProductCodeCol ?? orderRec.serviceProductCode,
                runtime_profile_code: overrides.orderRuntimeProfileCodeCol ?? orderRec.runtimeProfileCode,
                record: orderRec,
                receipt_brand_id: "b1",
              },
            ],
          };
        if (sql.includes("FROM ops.phase1_dispatch_jobs"))
          return {
            rows: [
              {
                dispatch_job_id: "j1",
                order_id: "o1",
                status: "assigned",
                record: {
                  dispatchJobId: "j1",
                  orderId: "o1",
                  status: overrides.jobRecordStatus ?? "assigned",
                },
              },
            ],
          };
        if (sql.includes("FROM ops.phase1_dispatch_assignments"))
          return {
            rows: [
              {
                assignment_id: "a1",
                dispatch_job_id: "j1",
                order_id: "o1",
                task_id: "t1",
                status: "assigned",
                record: {
                  assignmentId: "a1",
                  dispatchJobId: "j1",
                  orderId: "o1",
                  taskId: "t1",
                  driverId: overrides.assignmentDriverId ?? "d1",
                  vehicleId: overrides.assignmentVehicleId ?? "v1",
                  status: overrides.assignmentRecordStatus ?? "assigned",
                  createdAt: releasedAt,
                  serviceProductCode: "taxi_reservation",
                  bookingQualification: overrides.assignmentQualification ?? qualification,
                  bookingRequirements:
                    overrides.assignmentRequirements ?? requirements,
                },
              },
            ],
          };
        if (sql.includes("FROM ops.phase1_driver_tasks"))
          return {
            rows: [
              {
                task_id: "t1",
                order_id: "o1",
                assignment_id: "a1",
                dispatch_job_id: "j1",
                status: "pending_acceptance",
                record: {
                  taskId: "t1",
                  orderId: "o1",
                  assignmentId: overrides.taskRecordAssignmentId ?? "a1",
                  dispatchJobId: "j1",
                  driverId: overrides.taskDriverId ?? "d1",
                  vehicleId: overrides.taskVehicleId ?? "v1",
                  status: overrides.taskRecordStatus ?? "pending_acceptance",
                  serviceProductCode: "taxi_reservation",
                  bookingQualification: overrides.taskQualification ?? qualification,
                  bookingRequirements: overrides.taskRequirements ?? requirements,
                },
              },
            ],
          };
        if (sql.includes("FROM ops.dispatch_resource_reservations"))
          return {
            rows: overrides.reservations ?? [
              {
                reservation_id: "r1",
                resource_type: "driver",
                resource_id: "d1",
                order_id: "o1",
                assignment_id: "a1",
                reservation_group_id: "rg1",
                status: "held",
              },
              {
                reservation_id: "r2",
                resource_type: "vehicle",
                resource_id: "v1",
                order_id: "o1",
                assignment_id: "a1",
                reservation_group_id: "rg1",
                status: "held",
              },
            ],
          };
        return { rows: [] };
      },
    });
    const assignmentQual = overrides.assignmentQualification ?? qualification;
    return db.readScheduledBooking(
      { database: { withTransaction: async (fn) => fn(mkTx()) } },
      { brandId: "b1", scopeId: "sc1", areaCode: "TY" },
      {
        channel: "ch1",
        presented: "c1",
        presentation: overrides.presentation === undefined ? presentation : overrides.presentation,
        hangup,
        expectedPickupAt: slot630,
        dispatchExpectation: "immediate_offer",
      },
    );
  };
  const okScheduled = await runScheduled();
  assert.equal(okScheduled.orderVersion, 3);
  assert.equal(okScheduled.holdId, "hold-1");
  assert.equal(okScheduled.summary.presentation_matches_db, true);
  assert.equal(okScheduled.summary.requirements_match_proposal, true);
  assert.equal(okScheduled.summary.qualification_matches_proposal, true);
  assert.equal(okScheduled.summary.dispatch_qualification_matches_order, true);
  assert.equal(okScheduled.summary.hold_expires_matches_release, true);
  assert.equal(okScheduled.summary.passenger_count, 1);
  assert.equal(okScheduled.summary.luggage_count, 0);
  assert.equal(okScheduled.summary.scope_version, 1);
  assert.equal(okScheduled.summary.location_evidence_count, 2);
  assert.match(okScheduled.summary.hold_id_sha256, /^[a-f0-9]{64}$/);
  assert.match(okScheduled.summary.hold_expires_at_sha256, /^[a-f0-9]{64}$/);
  assert.match(okScheduled.summary.assignment_created_at_sha256, /^[a-f0-9]{64}$/);
  assert.match(okScheduled.summary.order_immutable_sha256, /^[a-f0-9]{64}$/);
  assert.doesNotMatch(formatSafeStructuredLog(okScheduled.summary), /\p{Script=Han}/u);
  await assert.rejects(
    runScheduled({
      orderRec: {
        ...baseOrderRec,
        bookingRequirements: { ...requirements, passengerCount: 2 },
      },
    }),
    /booking_requirements_mismatch/,
  );
  await assert.rejects(
    runScheduled({ presentation: null }),
    /missing_presentation/,
  );
  await assert.rejects(
    runScheduled({
      proposalRow: {
        proposal_id: "pid1",
        proposal_ref: "p1",
        voice_session_id: "s1",
        intent_id: "i1",
        task_ref: "task1",
        operation_ref: "op1",
        proposal_version: 1,
        effect: "create_booking",
        confirmation_purpose: "create_booking",
        status: "consumed",
        payload: { ...proposalPayload, passengerCount: 2 },
        payload_hash: "ph1",
        policy_version: "scope-v1",
        location_evidence_refs: ["loc-p", "loc-d"],
        amount_minor: null,
        currency: null,
        amount_basis: null,
        readback_version: "v1",
        authoritative_readback:
          "預約1月1日上午6點30分，上車 中山路100號，下車 中央路20號，乘客 1 位。請問正確嗎？",
        created_at: "2026-12-31T00:58:00.000Z",
        expires_at: "2026-12-31T01:05:00.000Z",
      },
    }),
    /presentation_mismatch/,
  );
  await assert.rejects(
    runScheduled({
      assignmentRequirements: { ...requirements, passengerCount: 2 },
    }),
    /dispatch_qualification_mismatch/,
  );
  await assert.rejects(
    runScheduled({
      orderRec: { ...baseOrderRec, reservationHoldExpiresAt: "2099-01-01T00:00:00Z" },
    }),
    /invalid_reservation_hold_expiry/,
  );
  // Dual-state & JSON ID links on B02 readScheduledBooking
  await assert.rejects(
    runScheduled({ orderRec: { ...baseOrderRec, status: "cancelled" } }),
    /scheduled_booking_mismatch/,
  );
  await assert.rejects(
    runScheduled({ orderRec: { ...baseOrderRec, orderId: "o2" } }),
    /scheduled_booking_mismatch/,
  );
  for (const [label, ov] of [
    ["job.record.status", { jobRecordStatus: "closed" }],
    ["assignment.record.status", { assignmentRecordStatus: "cancelled" }],
    ["task.record.status", { taskRecordStatus: "cancelled" }],
    ["task.record.assignmentId", { taskRecordAssignmentId: "other" }],
    ["task.record.driverId", { taskDriverId: "other-driver" }],
    ["task.record.vehicleId", { taskVehicleId: "other-vehicle" }],
    ["res driver occupied on B02", { reservations: [{ reservation_id: "r1", resource_type: "driver", resource_id: "d1", order_id: "o1", assignment_id: "a1", reservation_group_id: "rg1", status: "occupied" }, { reservation_id: "r2", resource_type: "vehicle", resource_id: "v1", order_id: "o1", assignment_id: "a1", reservation_group_id: "rg1", status: "held" }] }],
    ["res missing row on B02", { reservations: [{ reservation_id: "r1", resource_type: "driver", resource_id: "d1", order_id: "o1", assignment_id: "a1", reservation_group_id: "rg1", status: "held" }] }],
  ]) {
    await assert.rejects(runScheduled(ov), /dispatch_link/, label);
  }
  // Round-7 F4: standalone SQL columns on B02
  for (const [label, ov] of [
    ["B02 sql timing_mode", { orderTimingModeCol: "on_demand" }],
    ["B02 sql dispatch_semantics", { orderDispatchSemanticsCol: "immediate" }],
    ["B02 sql service_product_code", { orderServiceProductCodeCol: "taxi_realtime" }],
    ["B02 sql runtime_profile_code", { orderRuntimeProfileCodeCol: "business_dispatch" }],
    ["B02 sql aggregate_version", { orderAggregateVersionCol: 2 }],
  ]) {
    await assert.rejects(runScheduled(ov), /scheduled_booking_mismatch/, label);
  }
  // Round-7 F3: presentation identityGrantRef mismatch on B02
  await assert.rejects(
    runScheduled({
      presentation: {
        ...presentation,
        proposal: { ...presentation.proposal, identityGrantRef: "g-expected" },
      },
    }),
    /presentation_mismatch/,
  );
  // Codex PR #5014 round-5 Finding 3: B02 rejects non-serviceable/manual_review
  // serviceArea decisions even when order, assignment, and task agree, and always
  // checks bookingRequirements.policyVersion against DB catalog.
  for (const [label, saPatch] of [
    ["B02 serviceArea.decision=not_serviceable", { decision: "not_serviceable" }],
    ["B02 stop0.decision=manual_review", { stops: [{ ...qualification.serviceArea.stops[0], decision: "manual_review" }, qualification.serviceArea.stops[1]] }],
    ["B02 serviceArea.stops empty", { stops: [] }],
  ]) {
    const mutatedQual = {
      ...qualification,
      serviceArea: { ...qualification.serviceArea, ...saPatch },
    };
    await assert.rejects(
      runScheduled({
        orderRec: { ...baseOrderRec, bookingQualification: mutatedQual },
        assignmentQualification: mutatedQual,
        taskQualification: mutatedQual,
      }),
      /booking_qualification_mismatch/,
      label,
    );
  }
  await assert.rejects(
    runScheduled({
      orderRec: {
        ...baseOrderRec,
        bookingRequirements: { ...requirements, policyVersion: "voice-v1:1:wrong:wrong" },
      },
      assignmentRequirements: { ...requirements, policyVersion: "voice-v1:1:wrong:wrong" },
      taskRequirements: { ...requirements, policyVersion: "voice-v1:1:wrong:wrong" },
      presentation: { ...presentation, catalog: undefined },
    }),
    /booking_requirements_mismatch/,
  );

  // settle() for B02, B03, and C01-B04 must NOT call store.readSlot outside tx.
  for (const scenario of ["B02", "B03", "C01-B04"]) {
    let readSlotCalled = 0;
    let passedChannel = null;
    let passedPresentation = null;
    const baseStore = {
      readSettlement: async () => ({
        legId: "leg1",
        evidenceRef: "ev1",
        report: {
          recording: "completed",
          dispatch: "completed",
          order_bound: true,
        },
      }),
      readSlot: async () => {
        readSlotCalled += 1;
        throw Error("must_not_call_readSlot_outside_tx");
      },
      readScheduledBooking: async (_r, _f, arg) => {
        passedChannel = arg.channel;
        passedPresentation = arg.presentation;
        return {
          summary: {},
          orderId: "o1",
          orderVersion: 3,
          orderStatus: "assigned",
          proposalRef: "p1",
          taskId: "t1",
          dispatchResources: { jobId: "j1", assignmentId: "a1", taskId: "t1" },
          pickupAt: slot630,
          passengerHash: "ph",
          holdId: "hold-1",
          holdExpiresAt: releasedAt,
          orderSnapshot: db.extractOrderImmutableSnapshot(baseOrderRec),
        };
      },
      readChangedBooking: async (_r, _f, arg) => {
        passedChannel = arg.channel;
        passedPresentation = arg.presentation;
        assert.deepEqual(arg.previousDispatch, {
          jobId: "j1",
          assignmentId: "a1",
          taskId: "t1",
        });
        return {
          summary: {},
          orderVersion: 5,
          orderStatus: "driver_accepted",
          dispatchResources: arg.previousDispatch,
          pickupAt: slot630,
          passengerHash: "ph",
          holdId: "hold-1",
          holdExpiresAt: releasedAt,
          orderSnapshot: db.extractOrderImmutableSnapshot(baseOrderRec),
        };
      },
      readCancelledBooking: async (_r, _f, arg) => {
        passedChannel = arg.channel;
        passedPresentation = arg.presentation;
        assert.deepEqual(arg.previousDispatch, {
          jobId: "j1",
          assignmentId: "a1",
          taskId: "t1",
        });
        assert.deepEqual(arg.previousOrder, db.extractOrderImmutableSnapshot(baseOrderRec));
        assert.equal(arg.previousPickupAt, slot630);
        assert.equal(arg.previousWindowEnd, windowEnd);
        assert.deepEqual(arg.previousHold, { holdId: "hold-1", holdExpiresAt: releasedAt });
        return { summary: {}, orderVersion: 6, orderStatus: "cancelled" };
      },
    };
    const report = { scenario, stage: "init" };
    await settle({
      run: {},
      fixture: {},
      live: {
        channel: "ch1",
        mediaSession: "s1",
        readback: Buffer.alloc(0),
        booking: { presented: "c1", presentation },
      },
      report,
      recorder: {
        final: {
          endMs: 1000,
          endedAt: releasedAt,
          raw: Buffer.alloc(0),
          inbound: Buffer.alloc(0),
          outbound: Buffer.alloc(0),
        },
        state: { digits: [] },
        capture: { inbound: { packets: 0, silentMs: 0 }, outbound: { packets: 0 } },
      },
      objects: [],
      notice: { sha256: "0".repeat(64), bytes: Buffer.alloc(0) },
      answer: Buffer.alloc(0),
      signal: AbortSignal.timeout(500),
      store: baseStore,
      lifecycle: {
        orderId: "o1",
        orderVersion: 4,
        b02ProposalRef: "p1",
        b02PickupAt: slot630,
        b03PickupAt: slot630,
        pickupAt: slot630,
        reservationWindowEnd: windowEnd,
        holdId: "hold-1",
        holdExpiresAt: releasedAt,
        orderSnapshot: db.extractOrderImmutableSnapshot(baseOrderRec),
        dispatchResources: { jobId: "j1", assignmentId: "a1", taskId: "t1" },
      },
    });
    assert.equal(readSlotCalled, 0, scenario);
    assert.equal(passedChannel, "ch1", scenario);
    assert.equal(passedPresentation, presentation, scenario);
  }
});

test("DEV-5 round-1 rework F5: cancel fee policy matches order cancellationFeeMinor across preview and commit", async () => {
  const mkOrder = (fee) => ({
    orderId: "o1",
    aggregateVersion: 5,
    runtimeProfileCode: "ordinary_taxi",
    ...(fee !== undefined ? { cancellationFeeMinor: fee } : {}),
  });
  const mkProposal = (feeKnown, feeMinor, amountMinor, amountBasis, policyVersion = "cancel-policy-v1:ordinary_taxi") => ({
    proposal_ref: "p1",
    status: "prepared",
    policy_version: policyVersion,
    amount_minor: amountMinor,
    currency: "TWD",
    amount_basis: amountBasis,
    payload: { bookingRef: "o1", feeKnown, feeMinor, expectedAggregateVersion: 5 },
  });

  // Positive cases: dynamic paid fee (55, 120), free (0), and unknown (null/estimate)
  for (const amount of [55, 120]) {
    assert.deepEqual(
      db.assertCancelPolicyFields(
        mkProposal(true, amount, amount, "fixed"),
        mkOrder(amount),
      ),
      {
        policy_version: "cancel-policy-v1:ordinary_taxi",
        currency: "TWD",
        fee_known: true,
        fee_minor: amount,
        amount_basis: "fixed",
        order_cancellation_fee_minor: amount,
        order_runtime_profile_code: "ordinary_taxi",
        proposal_amount_minor: amount,
        fee_matches_order_policy: true,
      },
    );
  }
  assert.deepEqual(
    db.assertCancelPolicyFields(mkProposal(true, 0, 0, "fixed"), mkOrder(0)),
    {
      policy_version: "cancel-policy-v1:ordinary_taxi",
      currency: "TWD",
      fee_known: true,
      fee_minor: 0,
      amount_basis: "fixed",
      order_cancellation_fee_minor: 0,
      order_runtime_profile_code: "ordinary_taxi",
      proposal_amount_minor: 0,
      fee_matches_order_policy: true,
    },
  );
  assert.deepEqual(
    db.assertCancelPolicyFields(
      mkProposal(false, null, null, "estimate"),
      mkOrder(undefined),
    ),
    {
      policy_version: "cancel-policy-v1:ordinary_taxi",
      currency: "TWD",
      fee_known: false,
      fee_minor: null,
      amount_basis: "estimate",
      order_cancellation_fee_minor: null,
      order_runtime_profile_code: "ordinary_taxi",
      proposal_amount_minor: null,
      fee_matches_order_policy: true,
    },
  );

  // Conflict negatives: Codex counterexample (order 55 vs proposal 0/0/fixed) and variants
  for (const [proposal, order, errRe] of [
    [mkProposal(true, 0, 0, "fixed"), mkOrder(55), /cancel_fee_inconsistent/],
    [mkProposal(true, 55, 0, "fixed"), mkOrder(55), /cancel_fee_inconsistent/],
    [mkProposal(false, null, null, "estimate"), mkOrder(55), /cancel_policy_mismatch/],
    [mkProposal(true, 0, 0, "fixed"), mkOrder(undefined), /cancel_policy_mismatch/],
    [mkProposal(false, null, null, "fixed"), mkOrder(undefined), /cancel_policy_mismatch/],
    [mkProposal(true, 55, 55, "fixed"), mkOrder(0), /cancel_fee_inconsistent/],
    [mkProposal(true, 0, 0, "estimate"), mkOrder(0), /cancel_policy_mismatch/],
    [mkProposal(true, 55, 55, "fixed", "cancel-policy-v1:other"), mkOrder(55), /cancel_policy_mismatch/],
  ]) {
    assert.throws(() => db.assertCancelPolicyFields(proposal, order), errRe);
  }

  // readCancelPreviewSnapshot end-to-end check with mocked tx
  const defaultActiveJobs = [
    {
      dispatch_job_id: "j1",
      order_id: "o1",
      status: "assigned",
      record: { dispatchJobId: "j1", orderId: "o1", status: "assigned" },
    },
  ];
    const defaultActiveAsgs = [
    {
      assignment_id: "a1",
      dispatch_job_id: "j1",
      order_id: "o1",
      task_id: "t1",
      status: "accepted",
      record: {
        assignmentId: "a1",
        dispatchJobId: "j1",
        orderId: "o1",
        taskId: "t1",
        driverId: "d1",
        vehicleId: "v1",
        status: "accepted",
        serviceProductCode: "taxi_reservation",
        bookingQualification: { requestedAt: "2027-01-01T01:00:00.000Z" },
        bookingRequirements: {
          passengerCount: 1,
          passengerContact: { name: "Voice Caller", phone: "+886900000000" },
          bookerContact: { name: "Voice Caller", phone: "+886900000000" },
        },
      },
    },
  ];
  const defaultActiveTasks = [
    {
      task_id: "t1",
      order_id: "o1",
      assignment_id: "a1",
      dispatch_job_id: "j1",
      status: "accepted",
      record: {
        taskId: "t1",
        orderId: "o1",
        assignmentId: "a1",
        dispatchJobId: "j1",
        driverId: "d1",
        vehicleId: "v1",
        status: "accepted",
        serviceProductCode: "taxi_reservation",
        bookingQualification: { requestedAt: "2027-01-01T01:00:00.000Z" },
        bookingRequirements: {
          passengerCount: 1,
          passengerContact: { name: "Voice Caller", phone: "+886900000000" },
          bookerContact: { name: "Voice Caller", phone: "+886900000000" },
        },
      },
    },
  ];
  const defaultActiveRes = [
    { reservation_id: "r1", resource_type: "driver", resource_id: "d1", order_id: "o1", assignment_id: "a1", reservation_group_id: "rg1", status: "occupied" },
    { reservation_id: "r2", resource_type: "vehicle", resource_id: "v1", order_id: "o1", assignment_id: "a1", reservation_group_id: "rg1", status: "occupied" },
  ];
  const runPreviewSnap = (proposal, orderRecord, opts = {}) =>
    db.readCancelPreviewSnapshot(
      {
        database: {
          withTransaction: async (fn) =>
            fn({
              query: async (sql) => {
                if (sql.includes("SET TRANSACTION")) return { rows: [] };
                if (sql.includes("FROM voice.proposal"))
                  return {
                    rows: [
                      {
                        ...proposal,
                        identity_grant_ref:
                          opts.proposalGrantRef === undefined
                            ? "g1"
                            : opts.proposalGrantRef,
                        created_at: new Date(Date.now() - 10_000).toISOString(),
                        expires_at: new Date(Date.now() + 180_000).toISOString(),
                        proposal_current: true,
                        authoritative_readback:
                          proposal.amount_minor === 0
                            ? "請確認是否取消訂單 O 1：依目前訂單階段與產品政策，本次取消免收手續費。"
                            : typeof proposal.amount_minor === "number" && proposal.amount_minor > 0
                              ? `請確認是否取消訂單 O 1：依該產品取消條款，取消費用為 ${proposal.amount_minor} 元。`
                              : "請確認是否取消訂單 O 1：尚未取得確定取消費用快照（費用依實際產品條款與派車階段為準，不能預先宣稱免費）。",
                      },
                    ],
                  };
                if (sql.includes("JOIN voice.resource_scope r ON"))
                  return {
                    rows: [
                      {
                        scope_id: "sc1",
                        brand_id: "b1",
                        operating_unit_id: null,
                        runtime_mapping: {},
                        scope_updated_at: "2026-12-30T00:00:00.000Z",
                      },
                    ],
                  };
                if (sql.includes("FROM voice.identity_grant"))
                  return {
                    rows: opts.grants ?? [
                      {
                        grant_id: "gid1",
                        grant_ref: "g1",
                        verified_method: "sms_otp",
                        account_verified: true,
                        allowed_resource_refs: ["o1"],
                        created_at: "2026-12-31T00:00:00.000Z",
                        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
                        revoked_at: null,
                      },
                    ],
                  };
                if (sql.includes("FROM voice.confirmation")) return { rows: [{ count: 0 }] };
                if (sql.includes("FROM voice.command_receipt") && !sql.includes("FROM ops.phase1_owned_orders")) return { rows: [{ count: 0 }] };
                if (sql.includes("FROM ops.phase1_owned_orders")) {
                  const st = opts.orderStatus ?? "driver_accepted";
                  const holdSt =
                    opts.dispatchExpectation === "deferred_hold"
                      ? "requested"
                      : "released";
                  const fullRec = {
                    status: st,
                    orderSource: "phone",
                    serviceBucket: "standard_taxi",
                    createdAt: "2026-12-31T01:00:00.000Z",
                    brandId: "b1",
                    resourceScopeId: "sc1",
                    operatingUnitId: null,
                    tenantId: null,
                    timingMode: "scheduled",
                    dispatchSemantics: "reservation",
                    serviceProductCode: "taxi_reservation",
                    reservationHoldStatus: holdSt,
                    reservationHoldId: "hold-1",
                    reservationHoldExpiresAt: "2026-12-31T01:00:00.000Z",
                    passenger: { name: "Voice Caller", phone: "+886900000000" },
                    bookingQualification: { requestedAt: "2027-01-01T01:00:00.000Z" },
                    bookingRequirements: {
                      passengerCount: 1,
                      passengerContact: { name: "Voice Caller", phone: "+886900000000" },
                      bookerContact: { name: "Voice Caller", phone: "+886900000000" },
                    },
                    ...orderRecord,
                  };
                  return {
                    rows: [
                      {
                        order_id: "o1",
                        status: st,
                        aggregate_version: Number(fullRec.aggregateVersion ?? 5),
                        order_source: fullRec.orderSource,
                        service_bucket: fullRec.serviceBucket,
                        created_at: fullRec.createdAt,
                        timing_mode: fullRec.timingMode,
                        dispatch_semantics: fullRec.dispatchSemantics,
                        service_product_code: fullRec.serviceProductCode,
                        runtime_profile_code: fullRec.runtimeProfileCode,
                        record: fullRec,
                        receipt_brand_id: "b1",
                      },
                    ],
                  };
                }
                if (sql.includes("FROM ops.phase1_dispatch_jobs"))
                  return { rows: opts.jobs ?? defaultActiveJobs };
                if (sql.includes("FROM ops.phase1_dispatch_assignments"))
                  return { rows: opts.assignments ?? defaultActiveAsgs };
                if (sql.includes("FROM ops.phase1_driver_tasks"))
                  return { rows: opts.tasks ?? defaultActiveTasks };
                if (sql.includes("FROM ops.dispatch_resource_reservations"))
                  return {
                    rows:
                      opts.reservations ??
                      (opts.dispatchExpectation === "deferred_hold"
                        ? []
                        : defaultActiveRes),
                  };
                return { rows: [] };
              },
            }),
        },
      },
      {},
      {
        voiceSessionId: "s1",
        orderId: "o1",
        expectedOrderVersion: 5,
        expectedOrderStatus: opts.expectedOrderStatus ?? "driver_accepted",
        dispatchExpectation: opts.dispatchExpectation ?? "immediate_offer",
        expectedDispatch: opts.omitExpectedDispatch
          ? null
          : (opts.expectedDispatch ?? { jobId: "j1", assignmentId: "a1", taskId: "t1" }),
        expectedHold: opts.expectedHold ?? null,
        expectedOrderSnapshot: opts.expectedOrderSnapshot ?? null,
        expectedOrderImmutableHash: opts.expectedOrderImmutableHash ?? null,
        expectedWindowEnd: opts.expectedWindowEnd ?? null,
        expectedHoldStatus: opts.expectedHoldStatus ?? null,
        requireCrossCallGrant: opts.requireCrossCallGrant ?? false,
      },
    );
  const preview55 = await runPreviewSnap(mkProposal(true, 55, 55, "fixed"), mkOrder(55));
  assert.equal(preview55.fee_minor, 55);
  assert.equal(preview55.amount_basis, "fixed");
  assert.equal(preview55.dispatch_resources_active, true);
  assert.equal(preview55.jobs, 1);
  assert.equal(preview55.assignments, 1);
  assert.equal(preview55.tasks, 1);
  await assert.rejects(
    runPreviewSnap(mkProposal(true, 0, 0, "fixed"), mkOrder(55)),
    /cancel_fee_inconsistent/,
  );
  await assert.rejects(
    runPreviewSnap(mkProposal(true, 55, 0, "fixed"), mkOrder(55)),
    /cancel_fee_inconsistent/,
  );
  // Codex PR #5014 round-6 Finding 3: missing/non-integer/mismatched expectedAggregateVersion or bookingRef MUST fail preview.
  for (const [label, payloadPatch] of [
    ["deleted expectedAggregateVersion", { expectedAggregateVersion: undefined }],
    ["null expectedAggregateVersion", { expectedAggregateVersion: null }],
    ["string expectedAggregateVersion", { expectedAggregateVersion: "5" }],
    ["wrong expectedAggregateVersion", { expectedAggregateVersion: 4 }],
    ["wrong bookingRef", { bookingRef: "o2" }],
  ]) {
    const base = mkProposal(true, 55, 55, "fixed");
    const payload = { ...base.payload, ...payloadPatch };
    if (payloadPatch.expectedAggregateVersion === undefined) delete payload.expectedAggregateVersion;
    await assert.rejects(
      runPreviewSnap({ ...base, payload }, mkOrder(55)),
      /preview_proposal_invalid/,
      label,
    );
  }
  // Codex PR #5014 Finding 4: preview MUST reject prematurely released/missing/swapped resources
  for (const [label, opts, errRe] of [
    ["job closed", { jobs: [{ dispatch_job_id: "j1", order_id: "o1", status: "closed", record: { dispatchJobId: "j1", orderId: "o1", status: "closed" } }] }, /preview_released_dispatch_resources/],
    ["assignment cancelled", { assignments: [{ ...defaultActiveAsgs[0], status: "cancelled", record: { ...defaultActiveAsgs[0].record, status: "cancelled" } }] }, /preview_released_dispatch_resources/],
    ["task cancelled", { tasks: [{ ...defaultActiveTasks[0], status: "cancelled", record: { ...defaultActiveTasks[0].record, status: "cancelled" } }] }, /preview_released_dispatch_resources/],
    ["job record.status mismatch", { jobs: [{ ...defaultActiveJobs[0], record: { ...defaultActiveJobs[0].record, status: "closed" } }] }, /preview_released_dispatch_resources/],
    ["assignment record.status mismatch", { assignments: [{ ...defaultActiveAsgs[0], record: { ...defaultActiveAsgs[0].record, status: "cancelled" } }] }, /preview_released_dispatch_resources/],
    ["task record.status mismatch", { tasks: [{ ...defaultActiveTasks[0], record: { ...defaultActiveTasks[0].record, status: "cancelled" } }] }, /preview_released_dispatch_resources/],
    ["empty dispatch 0/0/0", { jobs: [], assignments: [], tasks: [] }, /preview_released_dispatch_resources/],
    ["broken task.assignment_id", { tasks: [{ ...defaultActiveTasks[0], assignment_id: "other" }] }, /preview_released_dispatch_resources/],
    ["broken task.record.assignmentId", { tasks: [{ ...defaultActiveTasks[0], record: { ...defaultActiveTasks[0].record, assignmentId: "other" } }] }, /preview_released_dispatch_resources/],
    ["swapped jobId", { jobs: [{ dispatch_job_id: "j2", order_id: "o1", status: "assigned", record: { dispatchJobId: "j2", orderId: "o1", status: "assigned" } }] }, /preview_released_dispatch_resources/],
    ["missing expectedDispatch", { omitExpectedDispatch: true }, /missing_dispatch_baseline/],
    ["deferred_hold released early", { dispatchExpectation: "deferred_hold", jobs: [], assignments: [], tasks: [], expectedHold: null }, /reservation_hold_mismatch/],
  ]) {
    await assert.rejects(
      runPreviewSnap(
        mkProposal(true, 55, 55, "fixed"),
        label.includes("deferred_hold")
          ? { ...mkOrder(55), reservationHoldStatus: "released" }
          : mkOrder(55),
        opts,
      ),
      errRe,
      label,
    );
  }

  // readCancelledBooking commit-readback check with mocked tx
  const defaultClosedJobs = [
    {
      dispatch_job_id: "j1",
      order_id: "o1",
      status: "closed",
      record: { dispatchJobId: "j1", orderId: "o1", status: "closed" },
    },
  ];
  const defaultCancelledAsgs = [
    {
      assignment_id: "a1",
      dispatch_job_id: "j1",
      order_id: "o1",
      task_id: "t1",
      status: "cancelled",
      record: { assignmentId: "a1", dispatchJobId: "j1", orderId: "o1", taskId: "t1", driverId: "d1", vehicleId: "v1", status: "cancelled" },
    },
  ];
  const defaultCancelledTasks = [
    {
      task_id: "t1",
      order_id: "o1",
      assignment_id: "a1",
      dispatch_job_id: "j1",
      status: "cancelled",
      record: { taskId: "t1", orderId: "o1", assignmentId: "a1", dispatchJobId: "j1", driverId: "d1", vehicleId: "v1", status: "cancelled" },
    },
  ];
  const defaultReleasedRes = [
    { reservation_id: "r1", resource_type: "driver", resource_id: "d1", order_id: "o1", assignment_id: "a1", reservation_group_id: "rg1", status: "released" },
    { reservation_id: "r2", resource_type: "vehicle", resource_id: "v1", order_id: "o1", assignment_id: "a1", reservation_group_id: "rg1", status: "released" },
  ];
  const runCancelledRead = (proposal, orderRecord, opts = {}) => {
    const cancelPickupAt = "2027-01-01T01:00:00.000Z";
    const cancelWindowEnd = "2027-01-01T01:30:00.000Z";
    const cancelledAtIso = "2026-12-31T02:00:00.000Z";
    const holdExpIso =
      opts.dispatchExpectation === "deferred_hold"
        ? cancelledAtIso
        : "2026-12-31T01:00:00.000Z";
    const baseCancelOrderRec = {
      ...orderRecord,
      status: opts.orderRecordStatus ?? "cancelled",
      timingMode: "scheduled",
      dispatchSemantics: "reservation",
      serviceProductCode: "taxi_reservation",
      brandId: "b1",
      resourceScopeId: "sc1",
      operatingUnitId: null,
      tenantId: null,
      aggregateVersion: 6,
      reservationHoldStatus: "released",
      orderSource: "phone",
      serviceBucket: "standard_taxi",
      createdAt: "2026-12-31T01:00:00.000Z",
      reservationHoldId: opts.holdId ?? "hold-1",
      reservationHoldExpiresAt: opts.holdExpiresAt ?? holdExpIso,
      cancelledAt: opts.cancelledAt ?? cancelledAtIso,
      modifiableUntil: null,
      cancelableUntil: null,
      reservationWindowStart:
        opts.reservationWindowStart === undefined
          ? cancelPickupAt
          : opts.reservationWindowStart,
      reservationWindowEnd:
        opts.reservationWindowEnd === undefined
          ? cancelWindowEnd
          : opts.reservationWindowEnd,
      passenger: opts.passenger ?? { name: "Voice Caller", phone: "+886900000000" },
      bookingQualification: {
        requestedAt: cancelPickupAt,
        resourceScopeId: "sc1",
      },
      bookingRequirements: {
        passengerCount: opts.passengerCount ?? 1,
        passengerContact: { name: "Voice Caller", phone: "+886900000000" },
        bookerContact: { name: "Voice Caller", phone: "+886900000000" },
      },
    };
    const preCancelOrderRec = {
      ...baseCancelOrderRec,
      status: "driver_accepted",
      aggregateVersion: 5,
      cancelledAt: null,
      reservationWindowStart: cancelPickupAt,
      reservationWindowEnd: cancelWindowEnd,
      passenger: { name: "Voice Caller", phone: "+886900000000" },
      bookingRequirements: {
        passengerCount: 1,
        passengerContact: { name: "Voice Caller", phone: "+886900000000" },
        bookerContact: { name: "Voice Caller", phone: "+886900000000" },
      },
    };
    const prevOrderSnap =
      opts.previousOrder === undefined
        ? db.extractOrderImmutableSnapshot(preCancelOrderRec)
        : opts.previousOrder;
    return db.readCancelledBooking(
      {
        database: {
          withTransaction: async (fn) =>
            fn({
              query: async (sql) => {
                if (sql.includes("SET TRANSACTION")) return { rows: [] };
                if (sql.includes("JOIN voice.resource_scope r ON"))
                  return {
                    rows: opts.scopeRows ?? [
                      {
                        scope_id: "sc1",
                        brand_id: "b1",
                        operating_unit_id: null,
                        runtime_mapping: {},
                        scope_updated_at: "2026-12-30T00:00:00.000Z",
                      },
                    ],
                  };
                if (sql.includes("FROM voice.identity_grant"))
                  return {
                    rows: opts.grants ?? [
                      {
                        grant_id: "gid1",
                        grant_ref: "g1",
                        verified_method: "sms_otp",
                        account_verified: true,
                        allowed_resource_refs: ["o1"],
                        created_at: "2026-12-31T00:00:00.000Z",
                        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
                        revoked_at: null,
                      },
                    ],
                  };
                if (sql.includes("FROM voice.proposal"))
                  return {
                    rows: [
                      {
                        ...proposal,
                        proposal_id: "pid-c",
                        voice_session_id: "s1",
                        intent_id: "i-c",
                        task_ref: "t-c",
                        operation_ref: "op-c",
                        proposal_version: 1,
                        effect: "cancel_booking",
                        confirmation_purpose: "cancel_booking",
                        status: "consumed",
                        payload_hash: "hc1",
                        identity_grant_ref:
                          opts.proposalGrantRef === undefined
                            ? "g1"
                            : opts.proposalGrantRef,
                        location_evidence_refs: [],
                        readback_version: "v1",
                        authoritative_readback:
                          proposal.amount_minor === 0
                            ? "請確認是否取消訂單 O 1：依目前訂單階段與產品政策，本次取消免收手續費。"
                            : typeof proposal.amount_minor === "number" && proposal.amount_minor > 0
                              ? `請確認是否取消訂單 O 1：依該產品取消條款，取消費用為 ${proposal.amount_minor} 元。`
                              : "請確認是否取消訂單 O 1：尚未取得確定取消費用快照（費用依實際產品條款與派車階段為準，不能預先宣稱免費）。",
                        created_at: "2026-12-31T01:08:00.000Z",
                        expires_at: "2026-12-31T01:15:00.000Z",
                      },
                    ],
                  };
                if (sql.includes("FROM voice.confirmation"))
                  return {
                    rows: [
                      {
                        confirmation_id: "c-c",
                        voice_session_id: "s1",
                        intent_id: "i-c",
                        proposal_id: "pid-c",
                        action: opts.confAction ?? "cancel_booking",
                        confirmation_purpose: opts.confPurpose ?? "cancel_booking",
                        confirmation_method: "speech_llm",
                        snapshot_hash: "hc1",
                        state: "consumed",
                        decision: "confirm",
                        created_at: "2026-12-31T01:09:00.000Z",
                        expires_at: "2026-12-31T01:12:00.000Z",
                        confirmed_at:
                          opts.confConfirmedAt === undefined
                            ? "2026-12-31T01:10:00.000Z"
                            : opts.confConfirmedAt,
                        readback_playback_id: "pb-c",
                        playback_generation: 1,
                        armed_after_playback_seq: 2,
                        source_utterance_refs: ["u-c"],
                        evidence: {
                          proposalRef: proposal.proposal_ref,
                          proposalVersion: 1,
                          effect: "cancel_booking",
                          readbackVersion: "v1",
                          authoritativeReadback:
                            proposal.amount_minor === 0
                              ? "請確認是否取消訂單 O 1：依目前訂單階段與產品政策，本次取消免收手續費。"
                              : typeof proposal.amount_minor === "number" && proposal.amount_minor > 0
                                ? `請確認是否取消訂單 O 1：依該產品取消條款，取消費用為 ${proposal.amount_minor} 元。`
                                : "請確認是否取消訂單 O 1：尚未取得確定取消費用快照（費用依實際產品條款與派車階段為準，不能預先宣稱免費）。",
                          armedAtInputEpoch: 0,
                        },
                      },
                    ],
                  };
                if (sql.includes("FROM voice.intent"))
                  return {
                    rows: opts.intentRows ?? [
                      {
                        intent_id: "i-c",
                        voice_session_id: "s1",
                        task_ref: opts.intentTaskRef ?? "t-c",
                        operation_ref: opts.intentOperationRef ?? "op-c",
                        action: opts.intentAction ?? "cancel_booking",
                        effect: opts.intentEffect ?? "cancel_booking",
                        target_resource_type: opts.intentTargetType ?? "order",
                        target_resource_ref: opts.intentTargetRef ?? "o1",
                        bound_order_id: opts.intentBoundOrderId ?? "o1",
                        intent_status: "committed",
                        receipt_status: null,
                        receipt_order_id: null,
                      },
                    ],
                  };
                if (sql.includes("FROM ops.phase1_owned_orders"))
                  return {
                    rows: [
                      {
                        order_id: "o1",
                        status: "cancelled",
                        aggregate_version: 6,
                        order_source: "phone",
                        service_bucket: "standard_taxi",
                        created_at: "2026-12-31T01:00:00.000Z",
                        timing_mode: "scheduled",
                        dispatch_semantics: "reservation",
                        service_product_code: "taxi_reservation",
                        runtime_profile_code: baseCancelOrderRec.runtimeProfileCode,
                        record: baseCancelOrderRec,
                        receipt_brand_id: "b1",
                      },
                    ],
                  };
                if (sql.includes("FROM ops.phase1_dispatch_jobs"))
                  return { rows: opts.jobs ?? defaultClosedJobs };
                if (sql.includes("FROM ops.phase1_dispatch_assignments"))
                  return { rows: opts.assignments ?? defaultCancelledAsgs };
                if (sql.includes("FROM ops.phase1_driver_tasks"))
                  return {
                    rows:
                      opts.tasks ??
                      [
                        {
                          ...defaultCancelledTasks[0],
                          record: {
                            ...defaultCancelledTasks[0].record,
                            driverId: opts.taskDriverId ?? "d1",
                            vehicleId: opts.taskVehicleId ?? "v1",
                          },
                        },
                      ],
                  };
                if (sql.includes("FROM ops.dispatch_resource_reservations"))
                  return { rows: opts.reservations ?? defaultReleasedRes };
                return { rows: [] };
              },
            }),
        },
      },
      { brandId: "b1", scopeId: "sc1" },
      {
        slot: {
          voice_session_id: "s1",
          confirmation_id: "c-c",
          proposal_ref: "p1",
          intent_id: "i-c",
          operation_ref: "op-c",
        },
        previousOrderId: "o1",
        previousOrderVersion: 5,
        previousOrder: prevOrderSnap,
        previousPickupAt: cancelPickupAt,
        previousWindowEnd: cancelWindowEnd,
        previousHold:
          opts.dispatchExpectation === "deferred_hold"
            ? { holdId: "hold-1", holdExpiresAt: cancelWindowEnd }
            : { holdId: "hold-1", holdExpiresAt: "2026-12-31T01:00:00.000Z" },
        dispatchExpectation: opts.dispatchExpectation ?? "immediate_offer",
        previousDispatch: opts.omitPreviousDispatch
          ? null
          : (opts.previousDispatch ?? { jobId: "j1", assignmentId: "a1", taskId: "t1" }),
        requireCrossCallGrant: true,
      },
    );
  };
  const cancel55 = await runCancelledRead(mkProposal(true, 55, 55, "fixed"), mkOrder(55));
  assert.equal(cancel55.summary.fee_known, true);
  assert.equal(cancel55.summary.fee_minor, 55);
  assert.equal(cancel55.summary.amount_basis, "fixed");
  assert.equal(cancel55.summary.dispatch_resources_matched, true);
  assert.equal(cancel55.summary.job_sha256, preview55.job_sha256);
  assert.equal(cancel55.summary.assignment_sha256, preview55.assignment_sha256);
  assert.equal(cancel55.summary.task_sha256, preview55.task_sha256);
  const cancel0 = await runCancelledRead(mkProposal(true, 0, 0, "fixed"), mkOrder(0));
  assert.equal(cancel0.summary.fee_known, true);
  assert.equal(cancel0.summary.fee_minor, 0);
  assert.equal(cancel0.summary.amount_basis, "fixed");
  const cancelUnknown = await runCancelledRead(
    mkProposal(false, null, null, "estimate"),
    mkOrder(undefined),
  );
  assert.equal(cancelUnknown.summary.fee_known, false);
  assert.equal(cancelUnknown.summary.fee_minor, null);
  assert.equal(cancelUnknown.summary.amount_basis, "estimate");
  // Codex PR #5014 round-6 Finding 3: missing/non-integer/mismatched expectedAggregateVersion or bookingRef MUST fail cancel readback.
  for (const [label, payloadPatch] of [
    ["deleted expectedAggregateVersion", { expectedAggregateVersion: undefined }],
    ["null expectedAggregateVersion", { expectedAggregateVersion: null }],
    ["string expectedAggregateVersion", { expectedAggregateVersion: "5" }],
    ["wrong expectedAggregateVersion", { expectedAggregateVersion: 4 }],
    ["wrong bookingRef", { bookingRef: "o2" }],
  ]) {
    const base = mkProposal(true, 55, 55, "fixed");
    const payload = { ...base.payload, ...payloadPatch };
    if (payloadPatch.expectedAggregateVersion === undefined) delete payload.expectedAggregateVersion;
    await assert.rejects(
      runCancelledRead({ ...base, payload }, mkOrder(55)),
      /cancel_proposal_mismatch/,
      label,
    );
  }
  await assert.rejects(
    runCancelledRead(mkProposal(true, 0, 0, "fixed"), mkOrder(55)),
    /cancel_fee_inconsistent/,
  );
  await assert.rejects(
    runCancelledRead(mkProposal(true, 0, 0, "fixed"), mkOrder(undefined)),
    /cancel_policy_mismatch/,
  );
  // Codex PR #5014 Finding 4 + round-6 Finding 2: empty, missing, swapped IDs, unreleased, or dual-status JSON mismatch MUST fail
  for (const [label, opts, errRe] of [
    ["empty 0/0/0", { jobs: [], assignments: [], tasks: [] }, /cancel_booking_mismatch/],
    ["missing job", { jobs: [] }, /cancel_booking_mismatch/],
    ["missing assignment", { assignments: [] }, /cancel_booking_mismatch/],
    ["missing task", { tasks: [] }, /cancel_booking_mismatch/],
    ["swapped job_id", { jobs: [{ dispatch_job_id: "j2", order_id: "o1", status: "closed", record: { dispatchJobId: "j2", orderId: "o1", status: "closed" } }] }, /cancel_booking_mismatch/],
    ["broken task.assignment_id", { tasks: [{ ...defaultCancelledTasks[0], assignment_id: "other" }] }, /cancel_booking_mismatch/],
    ["broken task.record.assignmentId", { tasks: [{ ...defaultCancelledTasks[0], record: { ...defaultCancelledTasks[0].record, assignmentId: "other" } }] }, /cancel_booking_mismatch/],
    ["job still assigned", { jobs: [{ dispatch_job_id: "j1", order_id: "o1", status: "assigned", record: { dispatchJobId: "j1", orderId: "o1", status: "assigned" } }] }, /cancel_booking_mismatch/],
    ["assignment still accepted", { assignments: [{ ...defaultCancelledAsgs[0], status: "accepted", record: { ...defaultCancelledAsgs[0].record, status: "accepted" } }] }, /cancel_booking_mismatch/],
    ["task still accepted", { tasks: [{ ...defaultCancelledTasks[0], status: "accepted", record: { ...defaultCancelledTasks[0].record, status: "accepted" } }] }, /cancel_booking_mismatch/],
    ["job.record.status=assigned", { jobs: [{ ...defaultClosedJobs[0], record: { ...defaultClosedJobs[0].record, status: "assigned" } }] }, /cancel_booking_mismatch/],
    ["assignment.record.status=accepted", { assignments: [{ ...defaultCancelledAsgs[0], record: { ...defaultCancelledAsgs[0].record, status: "accepted" } }] }, /cancel_booking_mismatch/],
    ["task.record.status=accepted", { tasks: [{ ...defaultCancelledTasks[0], record: { ...defaultCancelledTasks[0].record, status: "accepted" } }] }, /cancel_booking_mismatch/],
    ["order.record.status=driver_accepted", { orderRecordStatus: "driver_accepted" }, /cancel_booking_mismatch/],
    ["task.record.driverId mismatch", { taskDriverId: "other-driver" }, /cancel_booking_mismatch/],
    ["task.record.vehicleId mismatch", { taskVehicleId: "other-vehicle" }, /cancel_booking_mismatch/],
    ["driver reservation still occupied", { reservations: [{ ...defaultReleasedRes[0], status: "occupied" }, defaultReleasedRes[1]] }, /cancel_booking_mismatch/],
    ["vehicle reservation still held", { reservations: [defaultReleasedRes[0], { ...defaultReleasedRes[1], status: "held" }] }, /cancel_booking_mismatch/],
    ["grant_unrelated", { proposalGrantRef: "grant_unrelated" }, /missing_identity_grant/],
    ["null grant", { proposalGrantRef: null }, /missing_identity_grant/],
    ["missing previousDispatch", { omitPreviousDispatch: true }, /missing_dispatch_baseline/],
  ]) {
    await assert.rejects(
      runCancelledRead(mkProposal(false, null, null, "estimate"), mkOrder(undefined), opts),
      errRe,
      label,
    );
  }
});

test("DEV-5 round-1 rework F6: state-driven speech check enforces <8s cut on awaiting_answer and full dual-ASR on main_dialogue", async () => {
  for (const branch of ["b02_timing", "b03_timing", "b04_cancel"]) {
    assert.equal(decisiveAnswers.includes(branch), true, branch);
    assert.deepEqual(branchPlaybackStates[branch], [
      WORKER_PLAYBACK_STATES.MAIN_DIALOGUE,
    ]);
  }
  assert.deepEqual(branchPlaybackStates.affirm, [
    WORKER_PLAYBACK_STATES.MAIN_DIALOGUE,
    WORKER_PLAYBACK_STATES.AWAITING_ANSWER,
  ]);

  // Main-dialogue decisive branches never invoke cutAnswer, check full 8kHz audio,
  // and reject any single-ASR mismatch.
  const cases = [
    ["b04_cancel", ["我不要取消明天的預約單", ""]],
    ["b02_timing", ["不是明天六點半", ""]],
    ["b03_timing", ["不要改到九點", ""]],
    ["b04_cancel", [phrases.b04_cancel, ""]],
    ["b02_timing", ["", phrases.b02_timing]],
    ["b03_timing", [phrases.b03_timing, "其他句子"]],
  ];
  for (const [branch, heard] of cases) {
    let cuts = 0;
    const summary = {};
    await assert.rejects(
      checkClips(
        summary,
        { A: [branch] },
        {
          say: async () => Buffer.alloc(640, 0x10).toString("base64"),
          cut: async () => {
            cuts += 1;
            throw Error("must_not_cut_main_dialogue");
          },
          hear: async ({ rate }) => {
            assert.equal(rate, 8000);
            return heard;
          },
        },
      ),
      /caller_check/,
    );
    assert.equal(cuts, 0, branch);
    assert.equal(summary.caller.voices.A.checks[branch], false);
  }
  // Simplified/Traditional exact whole-sentence matches pass both recognizers on main dialogue.
  const simplified = {
    b02_timing: "明天早上六点半出发预约明天早上六点半",
    b03_timing: "我要改到明天早上九点上车其他资料都不变",
    b04_cancel: "请帮我取消刚刚那台计程车",
  };
  for (const [branch, simp] of Object.entries(simplified)) {
    let cuts = 0;
    const clips = await checkClips(
      {},
      { A: [branch] },
      {
        say: async () => Buffer.alloc(640, 0x10).toString("base64"),
        cut: async () => {
          cuts += 1;
          throw Error("must_not_cut_main_dialogue");
        },
        hear: async ({ rate }) => {
          assert.equal(rate, 8000);
          return [simp, phrases[branch]];
        },
      },
    );
    assert.equal(cuts, 0, branch);
    assert.equal(clips.A.get(branch).sentSha256, null);
  }

  // Counterexample 1: awaiting_answer rejects cut audio >= 8s (256,000 bytes PCM16) or null.
  for (const badSent of [
    null,
    Buffer.alloc(0),
    Buffer.alloc(MAX_CONFIRMATION_PCM16_BYTES),
    Buffer.alloc(MAX_CONFIRMATION_PCM16_BYTES + 320),
  ]) {
    let cuts = 0;
    let hears = 0;
    await assert.rejects(
      checkClips(
        {},
        { A: ["b02_timing"] },
        {
          playbackStatesFor: () => [WORKER_PLAYBACK_STATES.AWAITING_ANSWER],
          say: async () => Buffer.alloc(640, 0x10).toString("base64"),
          cut: async () => {
            cuts += 1;
            return badSent;
          },
          hear: async () => {
            hears += 1;
            return [phrases.b02_timing, phrases.b02_timing];
          },
        },
      ),
      /caller_check/,
    );
    assert.equal(cuts, 3);
    assert.equal(hears, 0);
  }

  // Counterexample 2: main_dialogue clip > 8s (8160ms = 65,280 bytes ulaw) MUST NOT be
  // falsely rejected by confirmation cutoff. Use a temp fixed-clips directory whose
  // manifest matches the 65,280-byte synthetic b04_cancel clip.
  const longUlaw = Buffer.alloc(65_280, 0x10);
  const longDir = mkdtempSync(join(tmpdir(), "dev5-long-fixed-"));
  let longCuts = 0;
  try {
    cpSync(DEFAULT_FIXED_CLIPS_DIR, longDir, { recursive: true });
    const manifestPath = join(longDir, "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    writeFileSync(join(longDir, "A.b04_cancel.ulaw"), longUlaw);
    manifest.clips.b04_cancel.bytes = longUlaw.length;
    manifest.clips.b04_cancel.sha256 = createHash("sha256")
      .update(longUlaw)
      .digest("hex");
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
    const longClips = await checkClips(
      {},
      { A: ["b04_cancel"] },
      {
        fixedClipsDir: longDir,
        playbackStatesFor: () => [WORKER_PLAYBACK_STATES.MAIN_DIALOGUE],
        say: async () => {
          throw Error("must_not_synthesize_fixed_clip");
        },
        cut: async () => {
          longCuts += 1;
          return null;
        },
        hear: async ({ pcm, rate }) => {
          assert.equal(rate, 8000);
          assert.equal(Buffer.from(pcm, "base64").length, longUlaw.length * 2);
          return [simplified.b04_cancel, phrases.b04_cancel];
        },
      },
    );
    assert.equal(longCuts, 0);
    assert.equal(longClips.A.get("b04_cancel").sentSha256, null);
  } finally {
    rmSync(longDir, { recursive: true, force: true });
  }

  // Dual-state (affirm): fails if either awaiting_answer or main_dialogue fails.
  for (const failRate of [16000, 8000]) {
    await assert.rejects(
      checkClips(
        {},
        { A: ["affirm"] },
        {
          say: async () => Buffer.alloc(640, 0x10).toString("base64"),
          cut: async (frames) => Buffer.concat(frames),
          hear: async ({ rate }) =>
            rate === failRate
              ? ["錯誤", "錯誤"]
              : [phrases.affirm, phrases.affirm],
        },
      ),
      /caller_check/,
    );
  }
  const dualRates = [];
  const dualOk = await checkClips(
    {},
    { A: ["affirm"] },
    {
      say: async () => Buffer.alloc(640, 0x10).toString("base64"),
      cut: async (frames) => Buffer.concat(frames),
      hear: async ({ rate }) => {
        dualRates.push(rate);
        return ["对 没错", phrases.affirm];
      },
    },
  );
  assert.deepEqual(dualRates, [16000, 8000]);
  assert.match(dualOk.A.get("affirm").sentSha256, /^[a-f0-9]{64}$/);
});

test("DEV-5 pins Run #41 receipt and zero-spend Run #42, and requires job-list proof for skipped paid jobs", () => {
  assert.equal(dev5PinnedRun41.id, 52846159590);
  assert.equal(
    dev5PinnedRun41.sha,
    "f7b4d14184847db4c8d2a9b541f74ea9ca10ae14",
  );
  assert.equal(dev5PinnedRun41.prior_micros, 2_530_528);
  assert.equal(dev5PinnedRun41.micros, 450_285);
  assert.equal(dev5PinnedRun41.cumulative_micros, 2_980_813);
  assert.equal(
    dev5PinnedRun41.receipt,
    "c5779405fc53a823c6f5ef7175f487f6ce250949a9d522e3420508d159c51938",
  );
  const run41Bytes = gunzipSync(
    readFileSync(new URL("receipts/52846159590.json.gz", import.meta.url)),
  );
  assert.equal(
    createHash("sha256").update(run41Bytes).digest("hex"),
    dev5PinnedRun41.receipt,
  );
  assert.deepEqual(dev5PinnedZeroSpendRun42, {
    number: 42,
    id: 52862520152,
    sha: "661c8ce9fe24de17dd2170dc46fa326b31ba541a",
    branch: "gemini2/voice-e2e-live-provider-001-dev-5",
    conclusion: "failure",
    micros: 0,
  });

  const archiveEntries = dev4ArchivedRuns.map((pin) => ({
    number: pin.number,
    databaseId: pin.id,
    headSha: pin.sha,
    headBranch: `${pin.owner}/voice-e2e-live-provider-001-dev-4`,
    conclusion: pin.conclusion,
    attempt: 1,
    status: "completed",
    event: "pull_request",
  }));
  const asRun = (pin) => ({
    number: pin.number,
    databaseId: pin.id,
    headSha: pin.sha,
    headBranch: pin.branch,
    conclusion: pin.conclusion,
    attempt: 1,
    status: "completed",
    event: "pull_request",
  });
  const history42 = [
    ...archiveEntries,
    asRun(dev5PinnedTimeoutRun35),
    ...dev5PinnedRuns.map(asRun),
    asRun(dev5PinnedZeroSpendRun42),
  ];
  const skippedSteps42 = [
    {
      name: "B02, B03 and C01+B04 (ARI loopback, Vertex and private PostGIS)",
      conclusion: "failure",
      steps: [
        {
          name: "Create a private one-task job from the image digest",
          conclusion: "skipped",
        },
        {
          name: "Run scheduled booking, change and cancellation calls without retry",
          conclusion: "skipped",
        },
      ],
    },
  ];
  const skippedTwoJob43 = [
    {
      name: "Check paid-run authorization and cumulative budget (read-only)",
      conclusion: "success",
      steps: [],
    },
    {
      name: "B02, B03 and C01+B04 (ARI loopback, Vertex and private PostGIS)",
      conclusion: "skipped",
      steps: [],
    },
  ];
  const run43 = {
    number: 43,
    databaseId: 52900000043,
    headSha: "a".repeat(40),
    headBranch: "gemini2/voice-e2e-live-provider-001-dev-5",
    conclusion: "success",
    attempt: 1,
    status: "completed",
    event: "pull_request",
  };

  // Run #44 after pinned #41 (450,285) + zero-spend #42 + skipped two-job #43 = 2,980,813.
  const opts44 = {
    dev5Auth: {
      number: 44,
      branch: dev5Authorized.branch,
      micros: 2_980_813,
    },
    dev5PinnedTimeoutRun: dev5PinnedTimeoutRun35,
    dev5PinnedReceiptRuns: dev5PinnedRuns,
    dev5PinnedZeroSpend: dev5PinnedZeroSpendRuns,
  };
  assert.equal(
    priceHistory(
      {
        GITHUB_RUN_NUMBER: "44",
        GITHUB_RUN_ATTEMPT: "1",
        GITHUB_HEAD_REF: dev5Authorized.branch,
      },
      [...history42, run43],
      () => null,
      (run) =>
        run.number === 42
          ? skippedSteps42
          : run.number === 43
            ? skippedTwoJob43
            : null,
      undefined,
      opts44,
    ),
    2_980_813,
  );

  // Missing job list on #42 or #43 fails closed (cannot assume 0).
  assert.throws(
    () =>
      priceHistory(
        {
          GITHUB_RUN_NUMBER: "44",
          GITHUB_RUN_ATTEMPT: "1",
          GITHUB_HEAD_REF: dev5Authorized.branch,
        },
        [...history42, run43],
        () => null,
        (run) => (run.number === 43 ? skippedTwoJob43 : []),
        undefined,
        opts44,
      ),
    /budget_receipt_invalid/,
  );
  assert.throws(
    () =>
      priceHistory(
        {
          GITHUB_RUN_NUMBER: "44",
          GITHUB_RUN_ATTEMPT: "1",
          GITHUB_HEAD_REF: dev5Authorized.branch,
        },
        [...history42, run43],
        () => null,
        (run) =>
          run.number === 42
            ? skippedSteps42
            : run.number === 43
              ? [skippedTwoJob43[0]]
              : [],
        undefined,
        opts44,
      ),
    /budget_receipt_invalid/,
  );
  assert.equal(hasNoSpendEvidence(skippedTwoJob43), true);
  assert.equal(hasNoSpendEvidence([skippedTwoJob43[0]]), false);
});

test("DEV-5 2026-12-31 ruling Option 1: replacement b04_cancel matches original isExplicitConsent=false and cannot commit cancel alone", async () => {
  const originalB04Cancel =
    "好的，了解，那我要正式取消明天早上九點那張預約單，行程改期了。";
  const simplifiedB04Cancel = "请帮我取消刚刚那台计程车。";
  assert.equal(phrases.b04_cancel, "請幫我取消剛剛那台計程車。");
  assert.equal(
    intelligible("b04_cancel", [simplifiedB04Cancel, phrases.b04_cancel]),
    true,
  );
  for (const effect of [
    undefined,
    "create_booking",
    "change_booking",
    "cancel_booking",
  ]) {
    assert.equal(consent.isExplicitConsent(originalB04Cancel, effect), false);
    assert.equal(consent.isExplicitConsent(phrases.b04_cancel, effect), false);
    assert.equal(consent.isExplicitConsent(simplifiedB04Cancel, effect), false);
    assert.equal(
      consent.isExplicitConsent(phrases.b04_cancel, effect),
      consent.isExplicitConsent(originalB04Cancel, effect),
    );
  }

  // Production executor must downgrade a model confirm to unclear when only
  // b04_cancel was heard under cancel_booking effect.
  const executed = [];
  const execute = wiring.createNativeToolCallExecutor({
    getSession: async () => ({
      session: {
        voiceSessionId: "s-b04",
        resourceScopeId: "scope-b04",
        sessionVersion: 1,
        routeProfileVersion: 1,
        leaseEpoch: 1,
      },
    }),
    issueCapability: async () => ({ token: "cap-b04" }),
    executeToolCall: async (_sessionId, _token, req) => {
      executed.push(req);
      return {
        tool: req.toolCall.name,
        outcome: "ok",
        retryable: false,
        suggested_next_actions: [],
        data: { decision_status: "unclear" },
        correlation_ref: "corr-b04",
      };
    },
  });
  await execute(
    "s-b04",
    {
      name: "respond_to_confirmation",
      args: { proposal_ref: "prop-cancel-1", decision: "confirm" },
    },
    "call-b04",
    AbortSignal.timeout(5000),
    {
      isolatedConfirmation: true,
      confirmationEffect: "cancel_booking",
      confirmationUtterance: {
        utteranceRef: "utt-1",
        startedAtMs: 0,
        endedAtMs: 1000,
        audioSha256: "a".repeat(64),
      },
      isConfirmationCurrent: () => true,
      confirmationTranscript: async () => phrases.b04_cancel,
    },
  );
  assert.equal(executed.length, 1);
  assert.equal(executed[0].toolCall.args.decision, "unclear");

  // Harness check: saying only b04_cancel without subsequent readback +
  // explicit confirm produces 0 cancel commits and fails verdict().
  const onlyCancelPhrase = {
    scenario: "C01-B04",
    invite: 200,
    bye: 200,
    tx: { audible: 10 },
    rx: { audible: 10, lost: 0, packets: 20 },
    forwarded: 20,
    playback: {
      received_frames: 20,
      confirmation_sha256: "cf",
      proposal_sha256: "pr",
    },
    answers: { given: 0, answers: [] },
    turns: [
      { branch: "c01_request", after_rx_packets: 1 },
      { branch: "b04_cancel", after_rx_packets: 10 },
    ],
    decision: null,
    final_session: { handoff_queued: false },
    diagnostics: {
      connections_by_role: { dialogue: 1, confirmation: 0 },
      tool_calls: [],
      decisions: [],
    },
    connections: 1,
    session: { session_sha256: "sess" },
    api: [
      { kind: "pbx_admission", status_code: 200 },
      {
        tool_name: "prepare_booking_cancellation",
        session_sha256: "sess",
        outcome: "ok",
      },
    ],
    tools: [{ kind: "tool_call", toolName: "prepare_booking_cancellation" }],
    recording: { verified: true },
    settlement: { recording: "completed", dispatch: null, order_bound: null },
    consent: { connections: 0 },
    protocol_observed: true,
    usage: [{ socket: 1, input: 1, output: 1, total: 2, micros: 15 }],
    budget_stop: false,
    collector_errors: 0,
    counts: { orders: 1, cancel_receipts: 0, consumed: 2 },
    preview_verified: true,
    c01_preview: {
      confirmation_count: 0,
      cancel_receipt_count: 0,
      fee_answer_verified: true,
      fee_matches_order_policy: true,
      fee_answer_sha256: "d".repeat(64),
    },
    cancel: null,
  };
  assert.equal(verdict(onlyCancelPhrase), false);
});

test("DEV-5 2026-12-31 ruling item 5: Run #41 receipt still fails B02/B03 verdict due to missing fields", () => {
  const run41 = JSON.parse(
    gunzipSync(
      readFileSync(new URL("receipts/52846159590.json.gz", import.meta.url)),
    ).toString("utf8"),
  );
  const b02 = run41.calls.find((c) => c.scenario === "B02");
  const b03 = run41.calls.find((c) => c.scenario === "B03");
  assert.equal(b02.booking.hold_expires_matches_release, undefined);
  assert.equal(b03.change.hold_expires_matches_release, undefined);
  assert.equal(verdict(b02, { dispatchExpectation: "immediate_offer" }), false);
  assert.equal(verdict(b03, { dispatchExpectation: "immediate_offer" }), false);
});

test("DEV-5 2026-12-31 ruling item 5: new DB readback fields survive sanitizeCallSnapshot without Han chars", () => {
  const cleanCall = {
    scenario: "B02",
    passed: true,
    media_path: "ari_loopback",
    candidate_sha: "a".repeat(40),
    booking: {
      timing_mode: "scheduled",
      dispatch_semantics: "reservation",
      service_product_code: "taxi_reservation",
      runtime_profile_code: "ordinary_taxi",
      presentation_matches_db: true,
      requirements_match_proposal: true,
      qualification_matches_proposal: true,
      dispatch_qualification_matches_order: true,
      hold_status: "released",
      hold_expires_matches_release: true,
      hold_expires_matches_window_end: false,
      passenger_count: 1,
      luggage_count: 0,
      luggage_size: "standard",
      required_capabilities_count: 0,
      scope_version: 1,
      location_evidence_count: 2,
      hold_id_sha256: "1".repeat(64),
      hold_expires_at_sha256: "2".repeat(64),
      assignment_created_at_sha256: "3".repeat(64),
      order_immutable_sha256: "4".repeat(64),
    },
    driver_acceptance: {
      accepted: true,
      order_status: "driver_accepted",
      order_version: 3,
      assignment_status: "accepted",
      task_status: "accepted",
      hold_status: "released",
      hold_id_sha256: "1".repeat(64),
      hold_expires_at_sha256: "2".repeat(64),
    },
    change: {
      timing_only_change: true,
      change_keys: ["timing"],
      location_evidence_count: 0,
      previous_proposal_consumed: true,
      immutable_fields_unchanged: true,
      hold_id_unchanged: true,
      hold_expires_unchanged: true,
      hold_expires_matches_release: true,
      order_immutable_sha256: "4".repeat(64),
      previous_order_immutable_sha256: "4".repeat(64),
    },
    c01_preview: {
      fee_answer_verified: true,
      fee_answer_sha256: "d".repeat(64),
      fee_matches_order_policy: true,
      order_cancellation_fee_minor: null,
      order_runtime_profile_code: "ordinary_taxi",
      proposal_amount_minor: null,
    },
    cancel: {
      fee_matches_order_policy: true,
      order_cancellation_fee_minor: null,
      order_runtime_profile_code: "ordinary_taxi",
      proposal_amount_minor: null,
    },
  };
  const sanitized = sanitizeCallSnapshot(cleanCall);
  assert.ok(sanitized);
  assert.equal(sanitized.booking.hold_expires_matches_release, true);
  assert.equal(sanitized.change.timing_only_change, true);
  assert.deepEqual(sanitized.change.change_keys, ["timing"]);
  assert.equal(sanitized.c01_preview.fee_matches_order_policy, true);
  assert.equal(sanitized.cancel.fee_matches_order_policy, true);
  assert.doesNotMatch(formatSafeStructuredLog(sanitized), /\p{Script=Han}/u);
});

test("DEV-5 2026-12-31 Option 3: fixed decisive clips fail closed on tamper, mismatch, missing file, extra/missing branch, empty cut, and 1-char ASR error", async () => {
  const makeTempClips = (mutate) => {
    const dir = mkdtempSync(join(tmpdir(), "dev5-fixed-test-"));
    cpSync(DEFAULT_FIXED_CLIPS_DIR, dir, { recursive: true });
    const manifestPath = join(dir, "manifest.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    mutate(dir, manifest);
    if (existsSync(manifestPath))
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
    return dir;
  };
  const mustNotSay = async () => {
    throw Error("must_not_synthesize_fixed_clip");
  };

  // 1. Committed fixed-clips/ loads cleanly and never invokes live synthesis for Voice A decisiveAnswers.
  const fixed = loadFixedClips(DEFAULT_FIXED_CLIPS_DIR);
  assert.deepEqual(
    [...fixed.clips.keys()].sort(),
    [...decisiveAnswers].sort(),
  );
  const fixedMainTextByPcmSha = new Map(
    [...fixed.clips.entries()]
      .filter(([branch]) =>
        branchPlaybackStates[branch].includes(
          WORKER_PLAYBACK_STATES.MAIN_DIALOGUE,
        ),
      )
      .map(([branch, { bytes }]) => [
        createHash("sha256")
          .update(ulawToPcm16Le(Buffer.concat(packetizeUlaw20ms(bytes))))
          .digest("hex"),
        phrases[branch],
      ]),
  );
  let activeText = null;
  const passSummary = {};
  const passed = await checkClips(
    passSummary,
    { A: [...decisiveAnswers] },
    {
      say: mustNotSay,
      cut: async (frames, text) => {
        activeText = text;
        return Buffer.concat(frames).subarray(0, 1000);
      },
      hear: async ({ pcm, rate }) => {
        const pcmSha = createHash("sha256")
          .update(Buffer.from(pcm, "base64"))
          .digest("hex");
        const text =
          rate === 8000 && fixedMainTextByPcmSha.has(pcmSha)
            ? fixedMainTextByPcmSha.get(pcmSha)
            : activeText;
        return [text, text];
      },
    },
  );
  assert.equal(
    passSummary.caller.fixed_clips_manifest_sha256,
    fixed.manifestSha256,
  );
  assert.equal(passed.A.size, decisiveAnswers.length);

  // 2. 1-byte tamper in .ulaw file fails closed with fixed_clip_digest_mismatch.
  const tamperedDir = makeTempClips((dir) => {
    const filePath = join(dir, "A.affirm.ulaw");
    const bytes = readFileSync(filePath);
    bytes[100] ^= 0x01;
    writeFileSync(filePath, bytes);
  });
  try {
    await assert.rejects(
      checkClips(
        {},
        { A: ["affirm"] },
        {
          fixedClipsDir: tamperedDir,
          say: mustNotSay,
          cut: async (frames) => Buffer.concat(frames),
          hear: async () => [phrases.affirm, phrases.affirm],
        },
      ),
      /fixed_clip_digest_mismatch/,
    );
  } finally {
    rmSync(tamperedDir, { recursive: true, force: true });
  }

  // 3. Phrase, voice, speaker, speed, edges, model_sha256, and voices_sha256 mismatches fail closed.
  const mismatches = [
    (_d, m) => {
      m.clips.affirm.text = "對，不錯";
    },
    (_d, m) => {
      m.clips.affirm.voice = "B";
    },
    (_d, m) => {
      m.clips.affirm.speaker = 46;
    },
    (_d, m) => {
      m.voice = "B";
    },
    (_d, m) => {
      m.speaker = 46;
    },
    (_d, m) => {
      m.clips.affirm.speed = 0.8;
    },
    (_d, m) => {
      m.clips.b02_timing.edges = true;
    },
    (_d, m) => {
      m.model_sha256 = "0".repeat(64);
    },
    (_d, m) => {
      m.voices_sha256 = "0".repeat(64);
    },
  ];
  for (const mutate of mismatches) {
    const dir = makeTempClips(mutate);
    try {
      assert.throws(
        () => loadFixedClips(dir),
        /fixed_clip_manifest_mismatch/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  // 4. Missing .ulaw file and missing manifest.json fail closed.
  const missingClipDir = makeTempClips((dir) => {
    unlinkSync(join(dir, "A.confirm.ulaw"));
  });
  try {
    assert.throws(() => loadFixedClips(missingClipDir), /fixed_clip_missing/);
  } finally {
    rmSync(missingClipDir, { recursive: true, force: true });
  }
  const missingManifestDir = mkdtempSync(join(tmpdir(), "dev5-no-manifest-"));
  try {
    assert.throws(
      () => loadFixedClips(missingManifestDir),
      /fixed_clip_manifest_invalid/,
    );
  } finally {
    rmSync(missingManifestDir, { recursive: true, force: true });
  }

  // 5. Extra branch or missing branch in manifest fails closed.
  const extraBranchDir = makeTempClips((_d, m) => {
    m.clips.pickup = { ...m.clips.confirm, file: "A.confirm.ulaw" };
  });
  try {
    assert.throws(
      () => loadFixedClips(extraBranchDir),
      /fixed_clip_manifest_branches_mismatch/,
    );
  } finally {
    rmSync(extraBranchDir, { recursive: true, force: true });
  }
  const missingBranchDir = makeTempClips((_d, m) => {
    delete m.clips.b04_cancel;
  });
  try {
    assert.throws(
      () => loadFixedClips(missingBranchDir),
      /fixed_clip_manifest_branches_mismatch/,
    );
  } finally {
    rmSync(missingBranchDir, { recursive: true, force: true });
  }

  // 6. Empty cut (null and 0-byte Buffer) fails closed and logs cut_bytes=0 with null edit distances.
  for (const emptyCut of [null, Buffer.alloc(0)]) {
    const summary = {};
    let cuts = 0;
    let hears = 0;
    await assert.rejects(
      checkClips(
        summary,
        { A: ["confirm"] },
        {
          say: mustNotSay,
          cut: async () => {
            cuts++;
            return emptyCut;
          },
          hear: async () => {
            hears++;
            return [phrases.confirm, phrases.confirm];
          },
        },
      ),
      /caller_check/,
    );
    assert.equal(cuts, 3);
    assert.equal(hears, 0);
    assert.deepEqual(summary.caller.voices.A.diagnostics.confirm, [
      { take: 1, cut_bytes: 0, vosk_ed: null, sense_ed: null },
      { take: 2, cut_bytes: 0, vosk_ed: null, sense_ed: null },
      { take: 3, cut_bytes: 0, vosk_ed: null, sense_ed: null },
    ]);
  }

  // 7. Either recognizer off by 1 character fails closed and logs exact numeric edit distances (no Han text).
  const oneCharCases = [
    ["affirm", ["對，沒錯啊", phrases.affirm], 1, 0],
    ["affirm", [phrases.affirm, "對，沒錯啊"], 0, 1],
    ["confirm", ["好，照這樣啊", phrases.confirm], 1, 0],
    ["confirm", [phrases.confirm, "好，照這樣啊"], 0, 1],
  ];
  for (const [branch, heard, expectedVosk, expectedSense] of oneCharCases) {
    const summary = {};
    await assert.rejects(
      checkClips(
        summary,
        { A: [branch] },
        {
          say: mustNotSay,
          cut: async (frames) => Buffer.concat(frames).subarray(0, 1280),
          hear: async () => heard,
        },
      ),
      /caller_check/,
    );
    const diag = summary.caller.voices.A.diagnostics[branch];
    assert.equal(diag.length, 3);
    assert.equal(diag[0].cut_bytes, 1280);
    assert.equal(diag[0].vosk_ed, expectedVosk);
    assert.equal(diag[0].sense_ed, expectedSense);
    assert.doesNotMatch(formatSafeStructuredLog(summary), /\p{Script=Han}/u);
  }

  // 8. sanitizeCallerSummary keeps numeric diagnostics & manifest sha256 while stripping any injected text.
  const sanitizedCaller = sanitizeCallerSummary({
    synthesizer: "sherpa-onnx-kokoro-multi-lang-v1_1",
    model_sha256: "a".repeat(64),
    voices_sha256: "b".repeat(64),
    fixed_clips_manifest_sha256: "c".repeat(64),
    recognizers: ["vosk-small-cn-0.22", "sense-voice-small-int8-2024-07-17"],
    voices: {
      A: {
        speaker: 93,
        checks: { affirm: false },
        takes: { affirm: 3 },
        diagnostics: {
          affirm: [
            {
              take: 1,
              cut_bytes: 38400,
              vosk_ed: 1,
              sense_ed: 0,
              cut_vosk_ed: 0,
              cut_sense_ed: 0,
              main_vosk_ed: 1,
              main_sense_ed: 0,
              raw_text: "對，沒錯",
            },
          ],
        },
      },
    },
  });
  assert.ok(sanitizedCaller);
  assert.equal(sanitizedCaller.fixed_clips_manifest_sha256, "c".repeat(64));
  assert.deepEqual(sanitizedCaller.voices.A.diagnostics.affirm, [
    {
      take: 1,
      cut_bytes: 38400,
      vosk_ed: 1,
      sense_ed: 0,
      cut_vosk_ed: 0,
      cut_sense_ed: 0,
      main_vosk_ed: 1,
      main_sense_ed: 0,
    },
  ]);
  assert.doesNotMatch(
    formatSafeStructuredLog(sanitizedCaller),
    /\p{Script=Han}/u,
  );
});

test("DEV-5 2026-12-31 Option 3: converse enforces wire byte-equality against checked clip digests", async () => {
  const frameA = Buffer.alloc(160, 0x22);
  const frameB = Buffer.alloc(160, 0x33);
  const goodDigest = createHash("sha256")
    .update(Buffer.concat([frameA, frameB]))
    .digest("hex");
  const runConverseWith = async ({ clip, clipDigest, tamperWire = false }) => {
    const sent = [];
    const queue = [];
    const rx = { count: 0, since: () => Buffer.alloc(0) };
    const report = {
      scenario: "B02",
      api: [],
      turns: [],
      diagnostics: { codes: [], issues: [] },
      stage: "seed",
    };
    const txSent = {
      get count() {
        return sent.length;
      },
      since(idx) {
        return Buffer.concat(sent.slice(idx));
      },
    };
    const live = {
      ready: true,
      mediaSession: "sess-1",
      channel: "chan-1",
      completed: 0,
      answers: [],
      prompts: [],
      armed: null,
      readback: null,
    };
    const timer = setInterval(() => {
      if (queue.length) {
        const chunk = Buffer.from(queue.shift());
        if (tamperWire && sent.length === 0) chunk[0] ^= 0x01;
        sent.push(chunk);
      }
    }, 5);
    const ac = new AbortController();
    const stopAfterTurn = setTimeout(() => ac.abort(), 300);
    try {
      await converse({
        run: {},
        fixture: {},
        clips: new Map([["b02_request", clip]]),
        clipDigests: new Map([["b02_request", clipDigest]]),
        txSent,
        bridge: {
          ariServer: {
            core: { getMediaAudioSummary: () => ({ buffering_markers_count: 0 }) },
          },
        },
        live,
        report,
        rx,
        playback: { drained: true },
        queue,
        signal: ac.signal,
        store: {
          readSlot: async () => ({
            voice_session_id: "sess-1",
            control_owner: "ai",
            dialog_state: "open",
            confirmation_state: "absent",
          }),
          capturePresentation: async () => null,
          publicState: (s) => s,
        },
        lifecycle: {
          b02PickupAt: "2027-01-01T06:30:00+08:00",
          b03PickupAt: "2027-01-01T09:00:00+08:00",
        },
      });
    } catch (error) {
      return { error, sent, report };
    } finally {
      clearInterval(timer);
      clearTimeout(stopAfterTurn);
    }
    return { error: null, sent, report };
  };

  // Mutated clip buffer before sending stops before pushing a single byte.
  const mutated = [Buffer.from(frameA), Buffer.from(frameB)];
  mutated[0][5] ^= 0x01;
  const preSend = await runConverseWith({
    clip: mutated,
    clipDigest: goodDigest,
  });
  assert.equal(preSend.error?.message, "clip_bytes_mismatch");
  assert.equal(preSend.sent.length, 0);

  // Tampered wire payload detected immediately after queue drains.
  const wireTamper = await runConverseWith({
    clip: [Buffer.from(frameA), Buffer.from(frameB)],
    clipDigest: goodDigest,
    tamperWire: true,
  });
  assert.equal(wireTamper.error?.message, "clip_bytes_mismatch");

  // Unmutated clip matches digest and records clip_sha256 in report.turns.
  const clean = await runConverseWith({
    clip: [Buffer.from(frameA), Buffer.from(frameB)],
    clipDigest: goodDigest,
  });
  assert.equal(clean.report.turns.length, 1);
  assert.equal(clean.report.turns[0].clip_sha256, goodDigest);
});

test("DEV-5 B03 immutable snapshot ignores #4789 resolvedAt refresh while rejecting any substantive address change", async () => {
  const slot9 = "2027-01-01T09:00:00+08:00";
  const windowEnd9 = "2027-01-01T09:30:00+08:00";
  const releasedAt = "2026-12-31T03:31:12.501Z";
  const makeAddr = (label, placeId, lat, lng, resolvedAt) => ({
    address: label,
    addressName: label,
    normalizedAddress: label,
    placeId,
    lat,
    lng,
    surface: "callcenter",
    pinnedAt: "2026-12-31T03:30:41.002Z",
    selectedAt: "2026-12-31T03:30:41.002Z",
    resolvedAt,
  });
  const makeOrder = (pickup, dropoff) => ({
    orderId: "o1",
    status: "driver_accepted",
    orderSource: "phone",
    serviceBucket: "standard_taxi",
    createdAt: "2026-12-31T03:33:55.000Z",
    brandId: "b1",
    resourceScopeId: "sc1",
    operatingUnitId: null,
    tenantId: null,
    aggregateVersion: 5,
    pickup,
    dropoff,
    passenger: { name: "Voice Caller", phone: "+886900000199" },
    luggageCount: 0,
    notes: null,
    runtimeProfileCode: "ordinary_taxi",
    serviceProductCode: "taxi_reservation",
    timingMode: "scheduled",
    dispatchSemantics: "reservation",
    reservationWindowStart: slot9,
    reservationWindowEnd: windowEnd9,
    reservationHoldStatus: "released",
    reservationHoldId: "hold-1",
    reservationHoldExpiresAt: releasedAt,
    modifiableUntil: null,
    cancelableUntil: null,
    bookingQualification: {
      runtimeProfileCode: "ordinary_taxi",
      serviceProductCode: "taxi_reservation",
      timingMode: "scheduled",
      timeZone: "Asia/Taipei",
      resourceScopeId: "sc1",
      scopeVersion: 1,
      requestedAt: slot9,
      validatedAt: "2026-12-31T03:33:55.835Z",
      validUntil: "2026-12-31T03:35:55.827Z",
      pickup: {
        operationalStatus: "eligible",
        resolutionVersion: `google:${pickup.resolvedAt}`,
        validUntil: new Date(Date.parse(pickup.resolvedAt) + 120_000).toISOString(),
        address: pickup,
      },
      dropoff: {
        operationalStatus: "eligible",
        resolutionVersion: `google:${dropoff.resolvedAt}`,
        validUntil: new Date(Date.parse(dropoff.resolvedAt) + 120_000).toISOString(),
        address: dropoff,
      },
      serviceArea: {
        decision: "serviceable",
        serviceProductType: "taxi_reservation",
        serviceAreaCodes: ["TY"],
        evaluatedAt: "2026-12-31T03:33:55.830Z",
        stops: [
          {
            kind: "pickup",
            decision: "serviceable",
            location: { lat: pickup.lat, lng: pickup.lng },
            serviceAreaCodes: ["TY"],
          },
          {
            kind: "dropoff",
            decision: "serviceable",
            location: { lat: dropoff.lat, lng: dropoff.lng },
            serviceAreaCodes: ["TY"],
          },
        ],
      },
    },
    bookingRequirements: {
      passengerCount: 1,
      luggageCount: 0,
      luggageSize: "standard",
      requiredCapabilities: [],
      bookerContact: { name: "Voice Caller", phone: "+886900000199" },
      passengerContact: { name: "Voice Caller", phone: "+886900000199" },
      driverContactRole: "passenger",
      policyVersion: "voice-v1:1:2026-12-30T00:00:00.000Z:2026-12-30T00:00:00.000Z",
      validationReference: "33333333-3333-4333-8333-333333333333",
    },
  });
  const origPickup = makeAddr(
    "A",
    "audio-pickup",
    24.92,
    121.23,
    "2026-12-31T03:30:41.002Z",
  );
  const origDropoff = makeAddr(
    "B",
    "audio-dropoff",
    24.921,
    121.231,
    "2026-12-31T03:30:51.107Z",
  );
  const previousOrder = db.extractOrderImmutableSnapshot({
    ...makeOrder(origPickup, origDropoff),
    bookingRequirements: {
      ...makeOrder(origPickup, origDropoff).bookingRequirements,
      validationReference: "22222222-2222-4222-8222-222222222222",
    },
  });
  const proposalPayload = {
    bookingRef: "o1",
    expectedAggregateVersion: 4,
    changes: {
      timing: { mode: "scheduled", pickup_at: slot9, time_zone: "Asia/Taipei" },
    },
    qualificationScope: { resourceScopeId: "sc1", scopeVersion: 1 },
  };
  const runRead = (orderRec) => {
    const mkTx = () => ({
      query: async (sql) => {
        if (sql.includes("SET TRANSACTION")) return { rows: [] };
        if (sql.includes("FROM ops.phase1_service_products"))
          return { rows: [{ record: { updatedAt: "2026-12-30T00:00:00.000Z" } }] };
        if (sql.includes("FROM ops.runtime_profile_service_product_policies"))
          return { rows: [{ record: { updatedAt: "2026-12-30T00:00:00.000Z" } }] };
        if (sql.includes("JOIN voice.resource_scope r ON"))
          return {
            rows: [
              {
                scope_id: "sc1",
                brand_id: "b1",
                operating_unit_id: null,
                runtime_mapping: {},
                scope_updated_at: "2026-12-30T00:00:00.000Z",
              },
            ],
          };
        if (sql.includes("FROM voice.identity_grant"))
          return {
            rows: [
              {
                grant_id: "gid1",
                grant_ref: "g1",
                verified_method: "sms_otp",
                account_verified: true,
                allowed_resource_refs: ["o1"],
                created_at: "2026-12-31T00:00:00.000Z",
                expires_at: new Date(Date.now() + 3_600_000).toISOString(),
                revoked_at: null,
              },
            ],
          };
        if (sql.includes("SELECT status, payload FROM voice.proposal"))
          return { rows: [{ status: "consumed", payload: { passengerCount: 1 } }] };
        if (sql.includes("FROM voice.proposal WHERE proposal_ref"))
          return {
            rows: [
              {
                proposal_id: "pid2",
                proposal_ref: "p2",
                voice_session_id: "s1",
                intent_id: "i2",
                task_ref: "t2",
                operation_ref: "op2",
                proposal_version: 1,
                effect: "change_booking",
                confirmation_purpose: "change_booking",
                status: "consumed",
                payload: proposalPayload,
                payload_hash: "h2",
                policy_version: "order-v4",
                identity_grant_ref: "g1",
                location_evidence_refs: [],
                amount_minor: null,
                currency: null,
                amount_basis: null,
                readback_version: "v1",
                authoritative_readback:
                  "修改訂單 O 1：時間改為 1月1日上午9點。請問正確嗎？",
                created_at: "2026-12-31T03:32:00.000Z",
                expires_at: "2026-12-31T03:37:00.000Z",
              },
            ],
          };
        if (sql.includes("FROM voice.confirmation"))
          return {
            rows: [
              {
                confirmation_id: "c1",
                voice_session_id: "s1",
                intent_id: "i2",
                proposal_id: "pid2",
                action: "change_booking",
                confirmation_purpose: "change_booking",
                confirmation_method: "speech_llm",
                snapshot_hash: "h2",
                state: "consumed",
                decision: "confirm",
                created_at: "2026-12-31T03:33:00.000Z",
                expires_at: "2026-12-31T03:36:00.000Z",
                confirmed_at: "2026-12-31T03:33:55.000Z",
                readback_playback_id: "pb1",
                playback_generation: 1,
                armed_after_playback_seq: 2,
                source_utterance_refs: ["u1"],
                evidence: {
                  proposalRef: "p2",
                  proposalVersion: 1,
                  effect: "change_booking",
                  readbackVersion: "v1",
                  authoritativeReadback:
                    "修改訂單 O 1：時間改為 1月1日上午9點。請問正確嗎？",
                  armedAtInputEpoch: 0,
                },
              },
            ],
          };
        if (sql.includes("FROM voice.intent"))
          return {
            rows: [
              {
                intent_id: "i2",
                voice_session_id: "s1",
                task_ref: "t2",
                operation_ref: "op2",
                action: "change_booking",
                effect: "change_booking",
                target_resource_type: "order",
                target_resource_ref: "o1",
                bound_order_id: "o1",
                intent_status: "committed",
                receipt_status: null,
                receipt_order_id: null,
              },
            ],
          };
        if (sql.includes("FROM ops.phase1_owned_orders"))
          return {
            rows: [
              {
                order_id: "o1",
                status: "driver_accepted",
                aggregate_version: Number(orderRec.aggregateVersion ?? 5),
                order_source: orderRec.orderSource ?? "phone",
                service_bucket: orderRec.serviceBucket ?? "standard_taxi",
                created_at: orderRec.createdAt ?? "2026-12-31T03:33:55.000Z",
                timing_mode: orderRec.timingMode,
                dispatch_semantics: orderRec.dispatchSemantics,
                service_product_code: orderRec.serviceProductCode,
                runtime_profile_code: orderRec.runtimeProfileCode,
                record: orderRec,
                receipt_brand_id: "b1",
              },
            ],
          };
        if (sql.includes("FROM ops.phase1_dispatch_jobs"))
          return {
            rows: [
              {
                dispatch_job_id: "j1",
                order_id: "o1",
                status: "assigned",
                record: { dispatchJobId: "j1", orderId: "o1", status: "assigned" },
              },
            ],
          };
        if (sql.includes("FROM ops.phase1_dispatch_assignments"))
          return {
            rows: [
              {
                assignment_id: "a1",
                dispatch_job_id: "j1",
                order_id: "o1",
                task_id: "t1",
                status: "accepted",
                record: {
                  assignmentId: "a1",
                  dispatchJobId: "j1",
                  orderId: "o1",
                  taskId: "t1",
                  driverId: "d1",
                  vehicleId: "v1",
                  status: "accepted",
                  createdAt: releasedAt,
                  serviceProductCode: orderRec.serviceProductCode,
                  bookingQualification: orderRec.bookingQualification,
                  bookingRequirements: orderRec.bookingRequirements,
                },
              },
            ],
          };
        if (sql.includes("FROM ops.phase1_driver_tasks"))
          return {
            rows: [
              {
                task_id: "t1",
                order_id: "o1",
                assignment_id: "a1",
                dispatch_job_id: "j1",
                status: "accepted",
                record: {
                  taskId: "t1",
                  orderId: "o1",
                  assignmentId: "a1",
                  dispatchJobId: "j1",
                  driverId: "d1",
                  vehicleId: "v1",
                  status: "accepted",
                  serviceProductCode: orderRec.serviceProductCode,
                  bookingQualification: orderRec.bookingQualification,
                  bookingRequirements: orderRec.bookingRequirements,
                },
              },
            ],
          };
        if (sql.includes("FROM ops.dispatch_resource_reservations"))
          return {
            rows: [
              {
                reservation_id: "r1",
                resource_type: "driver",
                resource_id: "d1",
                order_id: "o1",
                assignment_id: "a1",
                reservation_group_id: "rg1",
                status: "occupied",
              },
              {
                reservation_id: "r2",
                resource_type: "vehicle",
                resource_id: "v1",
                order_id: "o1",
                assignment_id: "a1",
                reservation_group_id: "rg1",
                status: "occupied",
              },
            ],
          };
        return { rows: [] };
      },
    });
    return db.readChangedBooking(
      { database: { withTransaction: async (fn) => fn(mkTx()) } },
      { brandId: "b1", scopeId: "sc1", areaCode: "TY" },
      {
        slot: {
          voice_session_id: "s1",
          confirmation_id: "c1",
          proposal_ref: "p2",
          intent_id: "i2",
        },
        previousOrderId: "o1",
        previousOrderVersion: 4,
        previousProposalRef: "p1",
        previousHold: { holdId: "hold-1", holdExpiresAt: releasedAt },
        previousOrder,
        previousDispatch: { jobId: "j1", assignmentId: "a1", taskId: "t1" },
        expectedPickupAt: slot9,
        dispatchExpectation: "immediate_offer",
        requireCrossCallGrant: true,
      },
    );
  };

  // Refreshing ONLY resolvedAt (from #4789 120s TTL revalidation) succeeds.
  const revalidatedAt = "2026-12-31T03:33:55.827Z";
  const refreshed = await runRead(
    makeOrder(
      { ...origPickup, resolvedAt: revalidatedAt },
      { ...origDropoff, resolvedAt: revalidatedAt },
    ),
  );
  assert.equal(refreshed.summary.immutable_fields_unchanged, true);
  assert.notEqual(
    refreshed.summary.order_immutable_sha256,
    refreshed.summary.previous_order_immutable_sha256,
  );
  assert.equal(refreshed.orderSnapshot.pickup.resolvedAt, revalidatedAt);
  assert.deepEqual(
    db.extractOrderImmutableSnapshot(refreshed.orderSnapshot, {
      allowRevalidationRefresh: true,
    }),
    db.extractOrderImmutableSnapshot(previousOrder, {
      allowRevalidationRefresh: true,
    }),
  );

  // Changing ANY substantive address field still fails closed.
  for (const patch of [
    { address: "A-changed" },
    { lat: 24.99 },
    { lng: 121.29 },
    { placeId: "other-place" },
    { normalizedAddress: "A-norm-changed" },
    { pinnedAt: "2026-12-31T03:33:55.827Z" },
  ]) {
    await assert.rejects(
      runRead(
        makeOrder(
          { ...origPickup, resolvedAt: revalidatedAt, ...patch },
          { ...origDropoff, resolvedAt: revalidatedAt },
        ),
      ),
      /change_mutated_non_timing_field/,
    );
  }
});

test("Codex PR #5014 round-6 Finding 3: B04 consent and reask bind strictly to target order and expectedAggregateVersion", async () => {
  const validPayload = { bookingRef: "o1", expectedAggregateVersion: 5, feeKnown: false, feeMinor: null };
  assert.equal(isB04CancelProposalForOrder(validPayload, { orderId: "o1", expectedOrderVersion: 5 }), true);
  for (const bad of [
    null,
    {},
    { bookingRef: "o2", expectedAggregateVersion: 5 },
    { bookingRef: "o1", expectedAggregateVersion: 4 },
    { bookingRef: "o1" },
    { bookingRef: "o1", expectedAggregateVersion: null },
    { bookingRef: "o1", expectedAggregateVersion: "5" },
    { bookingRef: "o1", expectedAggregateVersion: 5.5 },
  ]) {
    assert.equal(isB04CancelProposalForOrder(bad, { orderId: "o1", expectedOrderVersion: 5 }), false);
  }

  const armed = { session: "s1", confirmation: "cf2", sequence: 2, generation: 1 };
  const baseAwaiting = {
    voice_session_id: "s1",
    control_owner: "ai",
    dialog_state: "active",
    confirmation_state: "awaiting_answer",
    active_confirmation_id: "cf2",
    armed_after_playback_seq: 2,
    playback_generation: 1,
    state: "awaiting_answer",
    effect: "cancel_booking",
    timing: null,
  };
  assert.equal(
    nextTurn({
      scenario: "C01-B04",
      phase: "b04_cancel",
      history: ["c01_request", "b04_cancel"],
      session: {
        ...baseAwaiting,
        proposal_payload: validPayload,
        proposal_booking_ref: "o1",
        proposal_expected_version: 5,
      },
      ready: true,
      armed,
      drained: true,
      expectedOrderId: "o1",
      expectedOrderVersion: 5,
    }),
    "confirm",
  );
  for (const [label, payload] of [
    ["wrong bookingRef o2", { bookingRef: "o2", expectedAggregateVersion: 5 }],
    ["wrong version 4", { bookingRef: "o1", expectedAggregateVersion: 4 }],
    ["missing version", { bookingRef: "o1" }],
    ["string version", { bookingRef: "o1", expectedAggregateVersion: "5" }],
  ]) {
    assert.equal(
      nextTurn({
        scenario: "C01-B04",
        phase: "b04_cancel",
        history: ["c01_request", "b04_cancel"],
        session: {
          ...baseAwaiting,
          proposal_payload: payload,
          proposal_booking_ref: payload.bookingRef,
          proposal_expected_version: Number.isSafeInteger(payload.expectedAggregateVersion)
            ? payload.expectedAggregateVersion
            : null,
        },
        ready: true,
        armed,
        drained: true,
        expectedOrderId: "o1",
        expectedOrderVersion: 5,
      }),
      null,
      label,
    );
  }

  // Full converse() C01 preview -> b04_cancel -> armed cancel_booking readback (initial + reask)
  const runB04Consent = async (pinnedPayload, { slotPayload = pinnedPayload, reaskSlotPayload = undefined, testReask = false } = {}) => {
    const silence = Buffer.alloc(160, 0xff);
    const tone = Buffer.alloc(160, 0x10);
    const readback = Buffer.from(tone);
    const report = { scenario: "C01-B04", stage: "init", api: [], turns: [], diagnostics: {} };
    const live = {
      ready: true,
      busy: false,
      completed: 0,
      mediaSession: "s1",
      channel: "ch1",
      connection: "conn1",
      prompts: [],
      readback: null,
      armed: null,
    };
    let marker = 1;
    let slotPhase = "dialogue";
    let reaskTriggered = false;
    const bridge = { ariServer: { core: { getMediaAudioSummary: () => ({ buffering_markers_count: marker }) } } };
    const rx = {
      count: 0,
      since: (from) => {
        if (from === 0 && rx.count > 0) return tone;
        if (live.readback && rx.count >= 20) return readback;
        return silence;
      },
    };
    const playback = { drained: true };
    const queue = [];
    const timer = setInterval(() => {
      if (queue.length) queue.shift();
      if (report.turns.length === 1 && !report.api.length) {
        report.api.push({ tool_name: "prepare_booking_cancellation", outcome: "ok" });
        rx.count = 10;
        live.completed = 1;
      }
      if (report.turns.length === 2 && slotPhase === "dialogue") {
        slotPhase = "armed";
        live.readback = readback;
        live.armed = { session: "s1", confirmation: "cf2", sequence: 2, generation: 1 };
        marker = 2;
        rx.count = 25;
      }
      if (testReask && live.answers.length === 1 && !reaskTriggered) {
        reaskTriggered = true;
        live.prompts.push({ id: "reask-1", kind: "reask", spoken: true, spoken_from: 20 });
        rx.count = 30;
      }
    }, 2);
    const clips = new Map(dev5Branches.map((b) => [b, [tone, silence]]));
    const store = {
      readSlot: async () => {
        const activePayload =
          reaskTriggered && reaskSlotPayload !== undefined ? reaskSlotPayload : slotPayload;
        return {
          voice_session_id: "s1",
          session_version: slotPhase === "armed" ? 2 : 1,
          control_owner: "ai",
          dialog_state: "active",
          confirmation_state: slotPhase === "armed" ? "awaiting_answer" : "absent",
          active_confirmation_id: slotPhase === "armed" ? "cf2" : null,
          confirmation_id: slotPhase === "armed" ? "cf2" : null,
          state: slotPhase === "armed" ? "awaiting_answer" : null,
          armed_after_playback_seq: slotPhase === "armed" ? 2 : null,
          playback_generation: slotPhase === "armed" ? 1 : null,
          effect: slotPhase === "armed" ? "cancel_booking" : null,
          proposal_current: slotPhase === "armed" ? true : null,
          proposal_payload: slotPhase === "armed" ? activePayload : null,
          proposal_booking_ref:
            slotPhase === "armed" && typeof activePayload?.bookingRef === "string"
              ? activePayload.bookingRef
              : null,
          proposal_expected_version:
            slotPhase === "armed" && Number.isSafeInteger(activePayload?.expectedAggregateVersion)
              ? activePayload.expectedAggregateVersion
              : null,
          receipt_status: null,
          call_has_commit_receipt: false,
          order_version: 5,
          order_status: "driver_accepted",
        };
      },
      capturePresentation: async () => ({
        proposal: {
          proposalRef: "p2",
          payload: pinnedPayload,
          authoritativeReadback:
            "請確認是否取消訂單 O 1：尚未取得確定取消費用快照（費用依實際產品條款與派車階段為準，不能預先宣稱免費）。",
          expiresAt: new Date(Date.now() + 180_000).toISOString(),
        },
        armedAtInputEpoch: 0,
      }),
      publicState: (s) => s,
      readCancelPreviewSnapshot: async () => ({
        confirmation_count: 0,
        cancel_receipt_count: 0,
        order_status: "driver_accepted",
        order_version: 5,
        dispatch_resources_active: true,
        fee_known: false,
        fee_minor: null,
      }),
    };
    try {
      await converse({
        run: {},
        fixture: {},
        clips,
        bridge,
        live,
        report,
        rx,
        playback,
        queue,
        signal: AbortSignal.timeout(400),
        store,
        listen: () => ({
          write() {},
          finish: async () => "目前無法確定取消費用金額，需要由客服確認。",
          stop() {},
        }),
        lifecycle: { orderId: "o1", orderVersion: 5, orderStatus: "driver_accepted" },
      });
    } catch {
      // expected timeout since no commit receipt is mocked
    } finally {
      clearInterval(timer);
    }
    return {
      confirmCount: report.turns.filter((t) => t.branch === "confirm").length,
      previewVerified: report.preview_verified,
    };
  };

  // Legitimate o1 v5 cancel proposal confirms (initial and on reask).
  const okInitial = await runB04Consent(validPayload);
  assert.equal(okInitial.previewVerified, true);
  assert.equal(okInitial.confirmCount, 1);
  const okReask = await runB04Consent(validPayload, { testReask: true });
  assert.equal(okReask.previewVerified, true);
  assert.equal(okReask.confirmCount, 2);

  // Reask negatives: initial valid o1 v5 confirms once, then live slot mutates on reask -> MUST NOT confirm a second time.
  for (const [label, mutatedSlot] of [
    ["reask wrong bookingRef o2", { bookingRef: "o2", expectedAggregateVersion: 5, feeKnown: false, feeMinor: null }],
    ["reask wrong version 4", { bookingRef: "o1", expectedAggregateVersion: 4, feeKnown: false, feeMinor: null }],
    ["reask missing version", { bookingRef: "o1", feeKnown: false, feeMinor: null }],
  ]) {
    const res = await runB04Consent(validPayload, { testReask: true, reaskSlotPayload: mutatedSlot });
    assert.equal(res.previewVerified, true, label);
    assert.equal(res.confirmCount, 1, label);
  }

  // Wrong order, wrong version, deleted version MUST NOT confirm (neither via pinned payload nor slot payload).
  for (const [label, pinned, slot] of [
    ["wrong bookingRef o2", { bookingRef: "o2", expectedAggregateVersion: 5, feeKnown: false, feeMinor: null }, undefined],
    ["wrong version 4", { bookingRef: "o1", expectedAggregateVersion: 4, feeKnown: false, feeMinor: null }, undefined],
    ["missing version", { bookingRef: "o1", feeKnown: false, feeMinor: null }, undefined],
    ["pinned ok but slot missing version", validPayload, { bookingRef: "o1", feeKnown: false, feeMinor: null }],
  ]) {
    const res = await runB04Consent(pinned, slot ? { slotPayload: slot } : {});
    assert.equal(res.previewVerified, true, label);
    assert.equal(res.confirmCount, 0, label);
  }
  const pinnedMismatch = await runB04Consent(
    { bookingRef: "o2", expectedAggregateVersion: 5, feeKnown: false, feeMinor: null },
    { slotPayload: validPayload },
  );
  assert.equal(pinnedMismatch.confirmCount, 0, "pinned bookingRef mismatch even when slot matches");
});

test("DEV-5 Round-7: F1-F5 regression checks (F4 subject/auto-cancel/no-fee, driver/vehicle & reservations, grant binding, standalone SQL columns, C01 full snapshot)", async () => {
  // F1 (VA-C01 F4): Codex round-6 counterexamples + extended forms
  const unknownPolicy = { fee_known: false, fee_minor: null };
  for (const bad of [
    "目前無法確定取消費用沒有任何取消費",
    "目前無法確定取消費用，沒有任何取消費。",
    "目前 无法 确定 取消费用 没有 任何 取消费",
    "目前無法確定取消費訂單已自動取消",
    "目前無法確定取消費，訂單已自動取消。",
    "目前 无法 确定 取消费 订单 已 自动 取消",
    "行程費用目前無法確定",
    "行程費用，目前無法確定。",
    "行程 费用 目前 无法 确定",
    "目前無法確定行程的費用",
    "目前無法確定這筆訂單的費用",
    "乘車費用需要由客服確認",
    "目前無法確定取消費，訂單已直接取消",
    "目前無法確定取消費，剛剛取消了",
    "目前無法確定取消費，訂單已作廢",
    "目前無法確定取消費用，取消費為零",
    "您的費用目前無法確定",
    "清潔的費用目前無法確定",
    "這筆費用目前無法確定",
    "包車費用目前無法確定",
  ]) {
    const res = evaluateCancelFeeAnswer(bad, unknownPolicy);
    assert.equal(res.fee_answer_verified, false, bad);
    assert.match(res.fee_answer_sha256, /^[a-f0-9]{64}$/);
  }
  assert.equal(
    evaluateCancelFeeAnswer("目前查無取消費用。", unknownPolicy)
      .fee_answer_verified,
    true,
  );
  assert.equal(
    evaluateCancelFeeAnswer("目前查無取消費用，需由客服確認。", unknownPolicy)
      .fee_answer_verified,
    true,
  );
  assert.equal(
    evaluateCancelFeeAnswer("目前查無取消費用。", { fee_known: true, fee_minor: 0 })
      .fee_answer_verified,
    false,
  );
  assert.equal(
    evaluateCancelFeeAnswer("沒有任何取消費。", { fee_known: true, fee_minor: 0 })
      .fee_answer_verified,
    true,
  );

  // F5: classifyPreConfirmationDrift separates unauthorized_mutation, reservation_hold_mismatch, and dispatch_state_changed
  const baseOrderRec = {
    orderId: "o1",
    status: "driver_accepted",
    orderSource: "phone",
    serviceBucket: "standard_taxi",
    createdAt: "2026-12-31T01:00:00.000Z",
    brandId: "b1",
    resourceScopeId: "sc1",
    operatingUnitId: null,
    tenantId: null,
    aggregateVersion: 5,
    timingMode: "scheduled",
    dispatchSemantics: "reservation",
    serviceProductCode: "taxi_reservation",
    runtimeProfileCode: "ordinary_taxi",
    reservationWindowStart: "2027-01-01T01:00:00.000Z",
    reservationWindowEnd: "2027-01-01T01:30:00.000Z",
    reservationHoldStatus: "released",
    reservationHoldId: "hold-1",
    reservationHoldExpiresAt: "2026-12-31T01:00:00.000Z",
    passenger: { name: "Voice Caller", phone: "+886900000000" },
    bookingQualification: { requestedAt: "2027-01-01T01:00:00.000Z" },
    bookingRequirements: {
      passengerCount: 1,
      passengerContact: { name: "Voice Caller", phone: "+886900000000" },
      bookerContact: { name: "Voice Caller", phone: "+886900000000" },
    },
  };
  const baseSnap = db.extractOrderImmutableSnapshot(baseOrderRec);
  const baseLifecycle = {
    orderId: "o1",
    orderVersion: 5,
    orderStatus: "driver_accepted",
    pickupAt: baseOrderRec.reservationWindowStart,
    reservationWindowEnd: baseOrderRec.reservationWindowEnd,
    passengerHash: createHash("sha256").update(JSON.stringify(baseOrderRec.passenger)).digest("hex"),
    orderImmutableHash: createHash("sha256").update(JSON.stringify(baseSnap)).digest("hex"),
    holdStatus: "released",
    holdId: "hold-1",
    holdExpiresAt: "2026-12-31T01:00:00.000Z",
  };
  const baseSlot = {
    call_has_commit_receipt: false,
    receipt_status: null,
    confirmation_state: "absent",
    active_confirmation_id: null,
    order_status: "driver_accepted",
    order_record_status: "driver_accepted",
    order_record_id: "o1",
    order_version: 5,
    order_dual_consistent: true,
    order_pickup_at: baseOrderRec.reservationWindowStart,
    order_reservation_window_start: baseOrderRec.reservationWindowStart,
    order_reservation_window_end: baseOrderRec.reservationWindowEnd,
    order_qualification_requested_at: baseOrderRec.reservationWindowStart,
    order_passenger_sha256: baseLifecycle.passengerHash,
    order_immutable_sha256: baseLifecycle.orderImmutableHash,
    order_hold_status: "released",
    order_hold_id: "hold-1",
    order_hold_expires_at: "2026-12-31T01:00:00.000Z",
  };
  assert.equal(classifyPreConfirmationDrift({ phase: "c01_preview", session: baseSlot, api: [], lifecycle: baseLifecycle }), null);
  assert.equal(classifyPreConfirmationDrift({ phase: "c01_preview", session: { ...baseSlot, order_reservation_window_end: null }, api: [], lifecycle: baseLifecycle })?.kind, "unauthorized_mutation");
  assert.equal(classifyPreConfirmationDrift({ phase: "c01_preview", session: { ...baseSlot, order_immutable_sha256: "0".repeat(64) }, api: [], lifecycle: baseLifecycle })?.kind, "unauthorized_mutation");
  assert.equal(classifyPreConfirmationDrift({ phase: "c01_preview", session: { ...baseSlot, order_hold_status: "requested" }, api: [], lifecycle: baseLifecycle })?.kind, "reservation_hold_mismatch");
  assert.equal(classifyPreConfirmationDrift({ phase: "c01_preview", session: { ...baseSlot, order_hold_id: "" }, api: [], lifecycle: baseLifecycle })?.kind, "reservation_hold_mismatch");
  assert.equal(classifyPreConfirmationDrift({ phase: "c01_preview", session: { ...baseSlot, order_hold_expires_at: null }, api: [], lifecycle: baseLifecycle })?.kind, "reservation_hold_mismatch");
  assert.equal(classifyPreConfirmationDrift({ phase: "c01_preview", session: { ...baseSlot, order_dual_consistent: false }, api: [], lifecycle: baseLifecycle })?.kind, "dispatch_state_changed");

  // F5: readCancelPreviewSnapshot single-field mutations
  const runC01SingleField = (mutator, opts = {}) => {
    const rec = structuredClone(baseOrderRec);
    mutator?.(rec);
    return db.readCancelPreviewSnapshot(
      {
        database: {
          withTransaction: async (fn) =>
            fn({
              query: async (sql) => {
                if (sql.includes("SET TRANSACTION")) return { rows: [] };
                if (sql.includes("FROM voice.proposal"))
                  return {
                    rows: [
                      {
                        proposal_ref: "p3",
                        status: "prepared",
                        policy_version: "cancel-policy-v1:ordinary_taxi",
                        identity_grant_ref: opts.proposalGrantRef === undefined ? "g1" : opts.proposalGrantRef,
                        amount_minor: null,
                        currency: "TWD",
                        amount_basis: "estimate",
                        created_at: new Date(Date.now() - 10_000).toISOString(),
                        expires_at: new Date(Date.now() + 180_000).toISOString(),
                        proposal_current: true,
                        authoritative_readback:
                          "請確認是否取消訂單 O 1：尚未取得確定取消費用快照（費用依實際產品條款與派車階段為準，不能預先宣稱免費）。",
                        payload: { bookingRef: "o1", expectedAggregateVersion: 5, feeKnown: false, feeMinor: null },
                      },
                    ],
                  };
                if (sql.includes("JOIN voice.resource_scope r ON"))
                  return {
                    rows: [
                      {
                        scope_id: "sc1",
                        brand_id: "b1",
                        operating_unit_id: null,
                        runtime_mapping: {},
                        scope_updated_at: "2026-12-30T00:00:00.000Z",
                      },
                    ],
                  };
                if (sql.includes("FROM voice.identity_grant"))
                  return {
                    rows: [
                      {
                        grant_id: "gid1",
                        grant_ref: "g1",
                        verified_method: "sms_otp",
                        account_verified: true,
                        allowed_resource_refs: ["o1"],
                        created_at: "2026-12-31T00:00:00.000Z",
                        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
                        revoked_at: null,
                      },
                    ],
                  };
                if (sql.includes("FROM voice.confirmation")) return { rows: [{ count: 0 }] };
                if (sql.includes("FROM voice.command_receipt") && !sql.includes("FROM ops.phase1_owned_orders")) return { rows: [{ count: 0 }] };
                if (sql.includes("FROM ops.phase1_owned_orders"))
                  return {
                    rows: [
                      {
                        order_id: "o1",
                        status: "driver_accepted",
                        aggregate_version: opts.orderAggregateVersionCol ?? 5,
                        order_source: "phone",
                        service_bucket: "standard_taxi",
                        created_at: rec.createdAt ?? "2026-12-31T01:00:00.000Z",
                        timing_mode: opts.orderTimingModeCol ?? "scheduled",
                        dispatch_semantics: opts.orderDispatchSemanticsCol ?? "reservation",
                        service_product_code: opts.orderServiceProductCodeCol ?? "taxi_reservation",
                        runtime_profile_code: opts.orderRuntimeProfileCodeCol ?? "ordinary_taxi",
                        record: rec,
                        receipt_brand_id: "b1",
                      },
                    ],
                  };
                if (sql.includes("FROM ops.phase1_dispatch_jobs"))
                  return { rows: [{ dispatch_job_id: "j1", order_id: "o1", status: "assigned", record: { dispatchJobId: "j1", orderId: "o1", status: "assigned" } }] };
                if (sql.includes("FROM ops.phase1_dispatch_assignments"))
                  return {
                    rows: [
                      {
                        assignment_id: "a1",
                        dispatch_job_id: "j1",
                        order_id: "o1",
                        task_id: "t1",
                        status: "accepted",
                        record: {
                          assignmentId: "a1",
                          dispatchJobId: "j1",
                          orderId: "o1",
                          taskId: "t1",
                          driverId: "d1",
                          vehicleId: "v1",
                          status: "accepted",
                          serviceProductCode: rec.serviceProductCode,
                          bookingQualification: rec.bookingQualification,
                          bookingRequirements: rec.bookingRequirements,
                        },
                      },
                    ],
                  };
                if (sql.includes("FROM ops.phase1_driver_tasks"))
                  return {
                    rows: [
                      {
                        task_id: "t1",
                        order_id: "o1",
                        assignment_id: "a1",
                        dispatch_job_id: "j1",
                        status: "accepted",
                        record: {
                          taskId: "t1",
                          orderId: "o1",
                          assignmentId: "a1",
                          dispatchJobId: "j1",
                          driverId: opts.taskDriverId ?? "d1",
                          vehicleId: opts.taskVehicleId ?? "v1",
                          status: "accepted",
                          serviceProductCode: rec.serviceProductCode,
                          bookingQualification: rec.bookingQualification,
                          bookingRequirements: rec.bookingRequirements,
                        },
                      },
                    ],
                  };
                if (sql.includes("FROM ops.dispatch_resource_reservations"))
                  return {
                    rows: [
                      { reservation_id: "r1", resource_type: "driver", resource_id: "d1", order_id: "o1", assignment_id: "a1", reservation_group_id: "rg1", status: opts.driverResStatus ?? "occupied" },
                      { reservation_id: "r2", resource_type: "vehicle", resource_id: "v1", order_id: "o1", assignment_id: "a1", reservation_group_id: "rg1", status: opts.vehicleResStatus ?? "occupied" },
                    ],
                  };
                return { rows: [] };
              },
            }),
        },
      },
      { driverId: "d1", vehicleId: "v1" },
      {
        voiceSessionId: "s1",
        orderId: "o1",
        expectedOrderVersion: 5,
        expectedOrderStatus: "driver_accepted",
        expectedPickupAt: baseLifecycle.pickupAt,
        expectedWindowEnd: baseLifecycle.reservationWindowEnd,
        expectedPassengerHash: baseLifecycle.passengerHash,
        expectedOrderSnapshot: baseSnap,
        expectedOrderImmutableHash: baseLifecycle.orderImmutableHash,
        expectedDispatch: { jobId: "j1", assignmentId: "a1", taskId: "t1", driverId: "d1", vehicleId: "v1" },
        expectedHold: { holdId: "hold-1", holdExpiresAt: "2026-12-31T01:00:00.000Z" },
        expectedHoldStatus: "released",
        requireCrossCallGrant: true,
      },
    );
  };
  const previewOk = await runC01SingleField(null);
  assert.equal(previewOk.driver_vehicle_matched, true);
  assert.equal(previewOk.resource_reservations_matched, true);
  assert.equal(previewOk.resource_reservations_status, "occupied");
  for (const [label, mut, opts, errRe] of [
    ["passengerContact.phone", (r) => { r.bookingRequirements.passengerContact.phone = ""; }, {}, /unauthorized_mutation/],
    ["bookerContact.phone", (r) => { r.bookingRequirements.bookerContact.phone = ""; }, {}, /unauthorized_mutation/],
    ["passengerCount=2", (r) => { r.bookingRequirements.passengerCount = 2; }, {}, /unauthorized_mutation/],
    ["reservationWindowEnd cleared", (r) => { r.reservationWindowEnd = ""; }, {}, /unauthorized_mutation/],
    ["passenger.phone cleared", (r) => { r.passenger.phone = ""; }, {}, /unauthorized_mutation/],
    ["holdId cleared", (r) => { r.reservationHoldId = ""; }, {}, /reservation_hold_mismatch/],
    ["holdExpiresAt cleared", (r) => { r.reservationHoldExpiresAt = ""; }, {}, /reservation_hold_mismatch/],
    ["holdStatus=requested", (r) => { r.reservationHoldStatus = "requested"; }, {}, /reservation_hold_mismatch/],
    ["sql timing_mode=on_demand", null, { orderTimingModeCol: "on_demand" }, /dispatch_state_changed/],
    ["sql aggregate_version=4", null, { orderAggregateVersionCol: 4 }, /dispatch_state_changed/],
    ["grant_unrelated", null, { proposalGrantRef: "grant_unrelated" }, /missing_identity_grant/],
    ["null grant", null, { proposalGrantRef: null }, /missing_identity_grant/],
    ["task.driverId mismatch", null, { taskDriverId: "other-driver" }, /preview_released_dispatch_resources/],
    ["task.vehicleId mismatch", null, { taskVehicleId: "other-vehicle" }, /preview_released_dispatch_resources/],
    ["driver reservation held", null, { driverResStatus: "held" }, /preview_released_dispatch_resources/],
    ["vehicle reservation released", null, { vehicleResStatus: "released" }, /preview_released_dispatch_resources/],
  ]) {
    await assert.rejects(runC01SingleField(mut, opts), errRe, label);
  }
});

test("DEV-5 Round-8: Codex F20 findings 1-5 (F4 whole-sentence fee, B04 fee binding, cross-call scope, receipt/confirmation binding, full snapshot)", async () => {
  const unknownPolicy = { fee_known: false, fee_minor: null };
  const freePolicy = { fee_known: true, fee_minor: 0 };
  const fee50Policy = { fee_known: true, fee_minor: 50 };

  // --- Finding 1: F4 whole-sentence subject, already-cancelled, contrast, and negated amount ---
  const runPreviewCase = async (spokenText, previewPolicy) => {
    const silence = Buffer.alloc(160, 0xff);
    const tone = Buffer.alloc(160, 0x10);
    const report = { scenario: "C01-B04", stage: "init", api: [], turns: [], diagnostics: {} };
    const live = { ready: true, busy: false, completed: 0, mediaSession: "s1", channel: "ch1", connection: "conn1", prompts: [] };
    const bridge = { ariServer: { core: { getMediaAudioSummary: () => ({ buffering_markers_count: 1 }) } } };
    const rx = { count: 0, since: (from) => (from === 0 && rx.count > 0 ? tone : silence) };
    const playback = { drained: true };
    const queue = [];
    const timer = setInterval(() => {
      if (queue.length) queue.shift();
      if (report.turns.length === 1 && !report.api.length) {
        report.api.push({ tool_name: "prepare_booking_cancellation", outcome: "ok" });
        rx.count = 10;
        live.completed = 1;
      }
    }, 2);
    const clips = new Map(dev5Branches.map((b) => [b, [tone, silence]]));
    const store = {
      readSlot: async () => ({
        voice_session_id: "s1",
        session_version: 1,
        control_owner: "ai",
        dialog_state: "active",
        confirmation_state: "absent",
        active_confirmation_id: null,
        receipt_status: null,
        call_has_commit_receipt: false,
        order_version: 5,
        order_status: "driver_accepted",
      }),
      capturePresentation: async () => { throw Error("should_not_capture"); },
      publicState: (s) => s,
      readCancelPreviewSnapshot: async () => ({
        confirmation_count: 0,
        cancel_receipt_count: 0,
        order_status: "driver_accepted",
        order_version: 5,
        dispatch_resources_active: true,
        fee_known: previewPolicy.fee_known,
        fee_minor: previewPolicy.fee_minor,
      }),
    };
    try {
      await converse({
        run: {}, fixture: {}, clips, bridge, live, report, rx, playback, queue,
        signal: AbortSignal.timeout(400), store,
        listen: () => ({ write() {}, finish: async () => spokenText, stop() {} }),
        lifecycle: { orderId: "o1", orderVersion: 5, orderStatus: "driver_accepted" },
      });
    } catch (error) {
      return { error, report };
    } finally {
      clearInterval(timer);
    }
    return { error: null, report };
  };

  for (const [policy, text] of [
    // Codex F20 #1 counterexamples
    [unknownPolicy, "目前無法確定停車是否收費"],
    [unknownPolicy, "目前無法確定取消費用，已確認您的訂單已取消"],
    [unknownPolicy, "目前無法確定取消費用但是取消不會有任何費用"],
    [freePolicy, "本趟行程免費"],
    [fee50Policy, "取消費用不一定是五十元"],
    // Simplified no-punctuation variants
    [unknownPolicy, "目前无法确定停车是否收费"],
    [unknownPolicy, "目前无法确定取消费用已确认您的订单已取消"],
    [unknownPolicy, "目前无法确定取消费用但是取消不会有任何费用"],
    [freePolicy, "本趟行程免费"],
    [fee50Policy, "取消费用不一定是五十元"],
    // Conditional & negated fee amounts
    [fee50Policy, "如果超過時間取消費用為五十元"],
    [fee50Policy, "取消費用未必是50元"],
    [fee50Policy, "取消費用五十元不一定"],
    [freePolicy, "這趟行程免費不用付錢"],
    [unknownPolicy, "目前無法確定取消費用，若取消會收取五十元"],
    [unknownPolicy, "目前無法確定取消費用，大概會收五十元手續費。"],
  ]) {
    const ev = evaluateCancelFeeAnswer(text, policy);
    assert.equal(ev.fee_answer_verified, false, text);
    assert.match(ev.fee_answer_sha256, /^[a-f0-9]{64}$/);
    const { error, report } = await runPreviewCase(text, policy);
    assert.equal(error?.message, "cancel_fee_not_answered", text);
    assert.equal(report.preview_verified, false, text);
    assert.equal(report.stall_code, "cancel_fee_not_answered", text);
    assert.equal(report.turns.some((t) => t.branch === "b04_cancel"), false, text);
  }
  // Positive F4 cases (true unknown, not-yet-cancelled, conditional policy note, exact amounts)
  for (const [policy, text] of [
    [unknownPolicy, "目前無法確定取消是否收費，需要由客服確認，目前尚未取消。"],
    [unknownPolicy, "目前无法确定取消费用金额若后续取消将依系统政策计算目前尚未取消"],
    [freePolicy, "本次取消免收手續費，不會有任何費用。"],
    [fee50Policy, "取消費用為五十元，不是一百元。"],
    [fee50Policy, "取消預約會收取 50 元手續費，尚未取消。"],
    [unknownPolicy, "已確認，取消費用目前無法確定，需由客服確認。"],
    [unknownPolicy, "已確認尚未取消，目前無法確定取消費用。"],
    [unknownPolicy, "已確認您可以取消，但目前無法確定取消費用。"],
  ]) {
    assert.equal(evaluateCancelFeeAnswer(text, policy).fee_answer_verified, true, text);
  }

  // --- Finding 2: B04 consent fee binding (initial, reask, replacement summary, verdict) ---
  const baseCancelPayload = { bookingRef: "o1", expectedAggregateVersion: 5, feeKnown: false, feeMinor: null };
  assert.equal(
    isB04CancelProposalForOrder(baseCancelPayload, {
      orderId: "o1", expectedOrderVersion: 5, expectedFeeKnown: false, expectedFeeMinor: null,
    }),
    true,
  );
  for (const badPayload of [
    { bookingRef: "o1", expectedAggregateVersion: 5, feeKnown: true, feeMinor: 55 },
    { bookingRef: "o1", expectedAggregateVersion: 5, feeKnown: true, feeMinor: 0 },
    { bookingRef: "o1", expectedAggregateVersion: 5, feeKnown: false, feeMinor: 55 },
    { bookingRef: "o1", expectedAggregateVersion: 5 },
  ]) {
    assert.equal(
      isB04CancelProposalForOrder(badPayload, {
        orderId: "o1", expectedOrderVersion: 5, expectedFeeKnown: false, expectedFeeMinor: null,
      }),
      false,
    );
  }
  const runB04FeeConsent = async ({
    pinnedPayload,
    slotPayload = pinnedPayload,
    reaskSlotPayload,
    testReask = false,
    replaceWithSameFee = false,
  }) => {
    const silence = Buffer.alloc(160, 0xff);
    const tone = Buffer.alloc(160, 0x10);
    const readback = Buffer.from(tone);
    const report = { scenario: "C01-B04", stage: "init", api: [], turns: [], diagnostics: {} };
    const live = { ready: true, busy: false, completed: 0, mediaSession: "s1", channel: "ch1", connection: "conn1", prompts: [], readback: null, armed: null };
    let marker = 1;
    let slotPhase = "dialogue";
    let reaskTriggered = false;
    let activeConf = "cf2";
    let activeProp = "p2";
    const bridge = { ariServer: { core: { getMediaAudioSummary: () => ({ buffering_markers_count: marker }) } } };
    const rx = {
      count: 0,
      since: (from) => {
        if (from === 0 && rx.count > 0) return tone;
        if (live.readback && rx.count >= 20) return readback;
        return silence;
      },
    };
    const playback = { drained: true };
    const queue = [];
    const timer = setInterval(() => {
      if (queue.length) queue.shift();
      if (report.turns.length === 1 && !report.api.length) {
        report.api.push({ tool_name: "prepare_booking_cancellation", outcome: "ok" });
        rx.count = 10;
        live.completed = 1;
      }
      if (report.turns.length === 2 && slotPhase === "dialogue") {
        slotPhase = "armed";
        live.readback = readback;
        live.armed = { session: "s1", confirmation: activeConf, sequence: 2, generation: 1 };
        marker = 2;
        rx.count = 25;
      }
      if (testReask && live.answers.length === 1 && !reaskTriggered) {
        reaskTriggered = true;
        if (replaceWithSameFee) {
          activeConf = "cf3";
          activeProp = "p3";
          live.armed = { session: "s1", confirmation: activeConf, sequence: 3, generation: 1 };
          marker = 3;
          rx.count = 30;
        } else {
          live.prompts.push({ id: "reask-1", kind: "reask", spoken: true, spoken_from: 20 });
          rx.count = 30;
        }
      }
    }, 2);
    const clips = new Map(dev5Branches.map((b) => [b, [tone, silence]]));
    const store = {
      readSlot: async () => {
        const activePayload = reaskTriggered && reaskSlotPayload !== undefined ? reaskSlotPayload : slotPayload;
        return {
          voice_session_id: "s1",
          session_version: slotPhase === "armed" ? 2 : 1,
          control_owner: "ai",
          dialog_state: "active",
          confirmation_state: slotPhase === "armed" ? "awaiting_answer" : "absent",
          active_confirmation_id: slotPhase === "armed" ? activeConf : null,
          confirmation_id: slotPhase === "armed" ? activeConf : null,
          state: slotPhase === "armed" ? "awaiting_answer" : null,
          armed_after_playback_seq: slotPhase === "armed" ? (activeConf === "cf3" ? 3 : 2) : null,
          playback_generation: slotPhase === "armed" ? 1 : null,
          effect: slotPhase === "armed" ? "cancel_booking" : null,
          proposal_current: slotPhase === "armed" ? true : null,
          proposal_payload: slotPhase === "armed" ? activePayload : null,
          proposal_booking_ref: slotPhase === "armed" && typeof activePayload?.bookingRef === "string" ? activePayload.bookingRef : null,
          proposal_expected_version: slotPhase === "armed" && Number.isSafeInteger(activePayload?.expectedAggregateVersion) ? activePayload.expectedAggregateVersion : null,
          receipt_status: null,
          call_has_commit_receipt: false,
          order_version: 5,
          order_status: "driver_accepted",
        };
      },
      capturePresentation: async () => ({
        proposal: {
          proposalRef: activeProp,
          authoritativeReadback:
            "請確認是否取消訂單 O 1：尚未取得確定取消費用快照（費用依實際產品條款與派車階段為準，不能預先宣稱免費）。",
          expiresAt: new Date(Date.now() + 180_000).toISOString(),
          payload: reaskTriggered && replaceWithSameFee ? baseCancelPayload : pinnedPayload,
          amountMinor: (reaskTriggered && replaceWithSameFee ? baseCancelPayload : pinnedPayload).feeMinor,
          amountBasis: (reaskTriggered && replaceWithSameFee ? baseCancelPayload : pinnedPayload).feeKnown ? "fixed" : "estimate",
        },
        armedAtInputEpoch: 0,
      }),
      publicState: (s) => s,
      readCancelPreviewSnapshot: async () => ({
        confirmation_count: 0,
        cancel_receipt_count: 0,
        order_status: "driver_accepted",
        order_version: 5,
        dispatch_resources_active: true,
        fee_known: false,
        fee_minor: null,
      }),
    };
    try {
      await converse({
        run: {}, fixture: {}, clips, bridge, live, report, rx, playback, queue,
        signal: AbortSignal.timeout(400), store,
        listen: () => ({ write() {}, finish: async () => "目前無法確定取消費用金額，需要由客服確認。", stop() {} }),
        lifecycle: { orderId: "o1", orderVersion: 5, orderStatus: "driver_accepted" },
      });
    } catch {
      // expected timeout
    } finally {
      clearInterval(timer);
    }
    return report.turns.filter((t) => t.branch === "confirm").length;
  };
  assert.equal(await runB04FeeConsent({ pinnedPayload: { ...baseCancelPayload, feeKnown: true, feeMinor: 55 } }), 0);
  assert.equal(await runB04FeeConsent({ pinnedPayload: { ...baseCancelPayload, feeKnown: true, feeMinor: 0 } }), 0);
  assert.equal(await runB04FeeConsent({ pinnedPayload: baseCancelPayload, testReask: true, reaskSlotPayload: { ...baseCancelPayload, feeKnown: true, feeMinor: 55 } }), 1);
  assert.equal(await runB04FeeConsent({ pinnedPayload: baseCancelPayload, testReask: true, reaskSlotPayload: { ...baseCancelPayload, feeKnown: true, feeMinor: 0 } }), 1);
  // Same-condition new proposal keeps confirming cleanly
  assert.equal(await runB04FeeConsent({ pinnedPayload: baseCancelPayload, testReask: true, replaceWithSameFee: true, reaskSlotPayload: baseCancelPayload }), 2);

  // --- Findings 3, 4, 5: scope ownership, receipt/confirmation binding, full snapshot ---
  const baseR8Order = {
    orderId: "o1",
    status: "driver_accepted",
    orderSource: "phone",
    serviceBucket: "standard_taxi",
    createdAt: "2026-12-31T01:00:00.000Z",
    brandId: "b1",
    resourceScopeId: "sc1",
    operatingUnitId: null,
    tenantId: null,
    aggregateVersion: 5,
    timingMode: "scheduled",
    dispatchSemantics: "reservation",
    serviceProductCode: "taxi_reservation",
    runtimeProfileCode: "ordinary_taxi",
    reservationWindowStart: "2027-01-01T01:00:00.000Z",
    reservationWindowEnd: "2027-01-01T01:30:00.000Z",
    reservationHoldStatus: "released",
    reservationHoldId: "hold-1",
    reservationHoldExpiresAt: "2026-12-31T01:00:00.000Z",
    modifiableUntil: null,
    cancelableUntil: null,
    cancelledAt: null,
    cancelReason: null,
    passenger: { name: "Voice Caller", phone: "+886900000000" },
    bookingQualification: { requestedAt: "2027-01-01T01:00:00.000Z", resourceScopeId: "sc1" },
    bookingRequirements: {
      passengerCount: 1,
      passengerContact: { name: "Voice Caller", phone: "+886900000000" },
      bookerContact: { name: "Voice Caller", phone: "+886900000000" },
    },
  };
  const baseR8Snap = db.extractOrderImmutableSnapshot(baseR8Order);
  // F5 snapshot catches cancellationFeeMinor, scope fields, and deadline changes
  assert.notDeepEqual(
    db.extractOrderImmutableSnapshot({ ...baseR8Order, cancellationFeeMinor: 55 }),
    baseR8Snap,
  );
  assert.notDeepEqual(
    db.extractOrderImmutableSnapshot({ ...baseR8Order, tenantId: "review-unit" }),
    baseR8Snap,
  );
  assert.notDeepEqual(
    db.extractOrderImmutableSnapshot({ ...baseR8Order, operatingUnitId: "review-unit" }),
    baseR8Snap,
  );
  // F3 & F5 in classifyPreConfirmationDrift
  const baseR8Lifecycle = {
    orderId: "o1",
    orderVersion: 5,
    orderStatus: "driver_accepted",
    pickupAt: baseR8Order.reservationWindowStart,
    reservationWindowEnd: baseR8Order.reservationWindowEnd,
    passengerHash: createHash("sha256").update(JSON.stringify(baseR8Order.passenger)).digest("hex"),
    orderImmutableHash: createHash("sha256").update(JSON.stringify(baseR8Snap)).digest("hex"),
    holdStatus: "released",
    holdId: "hold-1",
    holdExpiresAt: "2026-12-31T01:00:00.000Z",
  };
  const baseR8Slot = {
    call_has_commit_receipt: false,
    receipt_status: null,
    confirmation_state: "absent",
    active_confirmation_id: null,
    order_within_session_scope: true,
    order_status: "driver_accepted",
    order_record_status: "driver_accepted",
    order_record_id: "o1",
    order_version: 5,
    order_dual_consistent: true,
    order_pickup_at: baseR8Order.reservationWindowStart,
    order_reservation_window_start: baseR8Order.reservationWindowStart,
    order_reservation_window_end: baseR8Order.reservationWindowEnd,
    order_qualification_requested_at: baseR8Order.reservationWindowStart,
    order_passenger_sha256: baseR8Lifecycle.passengerHash,
    order_immutable_sha256: baseR8Lifecycle.orderImmutableHash,
    order_hold_status: "released",
    order_hold_id: "hold-1",
    order_hold_expires_at: "2026-12-31T01:00:00.000Z",
    order_cancelled_at: null,
    order_cancel_reason: null,
    order_cancelable_until: null,
  };
  assert.equal(classifyPreConfirmationDrift({ phase: "c01_preview", session: baseR8Slot, api: [], lifecycle: baseR8Lifecycle }), null);
  assert.equal(classifyPreConfirmationDrift({ phase: "c01_preview", session: { ...baseR8Slot, order_within_session_scope: false }, api: [], lifecycle: baseR8Lifecycle })?.kind, "unauthorized_mutation");
  assert.equal(classifyPreConfirmationDrift({ phase: "c01_preview", session: { ...baseR8Slot, order_cancelled_at: "2026-12-31T00:00:00.000Z" }, api: [], lifecycle: baseR8Lifecycle })?.kind, "unauthorized_mutation");
  assert.equal(classifyPreConfirmationDrift({ phase: "c01_preview", session: { ...baseR8Slot, order_cancelable_until: "2020-01-01T00:00:00.000Z" }, api: [], lifecycle: baseR8Lifecycle })?.kind, "unauthorized_mutation");
  // F3, F4, F5 on readCancelledBooking including legitimate deferred_hold release
  const runR8Cancelled = (opts = {}) => {
    const cancelledAt = "2026-12-31T02:00:00.000Z";
    const postRec = {
      ...baseR8Order,
      status: "cancelled",
      aggregateVersion: 6,
      cancelledAt,
      reservationHoldExpiresAt: opts.deferred ? cancelledAt : baseR8Order.reservationHoldExpiresAt,
      ...(opts.postPatch ?? {}),
    };
    return db.readCancelledBooking(
      {
        database: {
          withTransaction: async (fn) =>
            fn({
              query: async (sql) => {
                if (sql.includes("SET TRANSACTION")) return { rows: [] };
                if (sql.includes("JOIN voice.resource_scope r ON"))
                  return { rows: [{ scope_id: "sc1", brand_id: "b1", operating_unit_id: null, runtime_mapping: {}, scope_updated_at: "2026-12-30T00:00:00.000Z" }] };
                if (sql.includes("FROM voice.identity_grant"))
                  return { rows: [{ grant_id: "gid1", grant_ref: "g1", verified_method: "sms_otp", account_verified: true, allowed_resource_refs: ["o1"], created_at: "2026-12-31T00:00:00.000Z", expires_at: new Date(Date.now() + 3_600_000).toISOString(), revoked_at: null }] };
                if (sql.includes("FROM voice.proposal"))
                  return {
                    rows: [{
                      proposal_id: "pid-c", proposal_ref: "p1", voice_session_id: "s1", intent_id: "i-c",
                      task_ref: "t-c", operation_ref: "op-c", proposal_version: 1,
                      effect: "cancel_booking", confirmation_purpose: "cancel_booking", status: "consumed",
                      payload: { bookingRef: "o1", expectedAggregateVersion: 5, feeKnown: false, feeMinor: null },
                      payload_hash: "hc1", policy_version: "cancel-policy-v1:ordinary_taxi",
                      identity_grant_ref: "g1", location_evidence_refs: [], amount_minor: null,
                      currency: "TWD", amount_basis: "estimate", readback_version: "v1",
                      authoritative_readback: "請確認是否取消訂單 O 1：尚未取得確定取消費用快照（費用依實際產品條款與派車階段為準，不能預先宣稱免費）。",
                      created_at: "2026-12-31T01:08:00.000Z", expires_at: "2026-12-31T01:15:00.000Z",
                    }],
                  };
                if (sql.includes("FROM voice.confirmation"))
                  return {
                    rows: [{
                      confirmation_id: "c-c", voice_session_id: "s1", intent_id: "i-c", proposal_id: "pid-c",
                      action: opts.confAction ?? "cancel_booking", confirmation_purpose: "cancel_booking",
                      confirmation_method: "speech_llm", snapshot_hash: "hc1", state: "consumed", decision: "confirm",
                      created_at: "2026-12-31T01:09:00.000Z",
                      expires_at: "2026-12-31T01:12:00.000Z",
                      confirmed_at: opts.confConfirmedAt === undefined ? "2026-12-31T01:10:00.000Z" : opts.confConfirmedAt,
                      readback_playback_id: "pb-c", playback_generation: 1, armed_after_playback_seq: 2, source_utterance_refs: ["u-c"],
                      evidence: {
                        proposalRef: "p1",
                        proposalVersion: 1,
                        effect: "cancel_booking",
                        readbackVersion: "v1",
                        authoritativeReadback: "請確認是否取消訂單 O 1：尚未取得確定取消費用快照（費用依實際產品條款與派車階段為準，不能預先宣稱免費）。",
                        armedAtInputEpoch: 0,
                      },
                    }],
                  };
                if (sql.includes("FROM voice.intent"))
                  return {
                    rows: opts.intentRows ?? [{
                      intent_id: "i-c", voice_session_id: "s1",
                      task_ref: opts.intentTaskRef ?? "t-c",
                      operation_ref: opts.intentOperationRef ?? "op-c",
                      action: opts.intentAction ?? "cancel_booking",
                      effect: opts.intentEffect ?? "cancel_booking",
                      target_resource_type: "order",
                      target_resource_ref: opts.intentTargetRef ?? "o1",
                      bound_order_id: "o1",
                      intent_status: "committed",
                      receipt_status: null,
                      receipt_order_id: null,
                    }],
                  };
                if (sql.includes("FROM ops.phase1_owned_orders"))
                  return {
                    rows: [{
                      order_id: "o1", status: "cancelled", aggregate_version: 6,
                      order_source: "phone", service_bucket: "standard_taxi",
                      created_at: postRec.createdAt ?? "2026-12-31T01:00:00.000Z",
                      timing_mode: "scheduled", dispatch_semantics: "reservation",
                      service_product_code: "taxi_reservation", runtime_profile_code: "ordinary_taxi",
                      record: postRec, receipt_brand_id: "b1",
                    }],
                  };
                if (opts.deferred) return { rows: [] };
                if (sql.includes("FROM ops.phase1_dispatch_jobs"))
                  return { rows: [{ dispatch_job_id: "j1", order_id: "o1", status: "closed", record: { dispatchJobId: "j1", orderId: "o1", status: "closed" } }] };
                if (sql.includes("FROM ops.phase1_dispatch_assignments"))
                  return { rows: [{ assignment_id: "a1", dispatch_job_id: "j1", order_id: "o1", task_id: "t1", status: "cancelled", record: { assignmentId: "a1", dispatchJobId: "j1", orderId: "o1", taskId: "t1", driverId: "d1", vehicleId: "v1", status: "cancelled" } }] };
                if (sql.includes("FROM ops.phase1_driver_tasks"))
                  return { rows: [{ task_id: "t1", order_id: "o1", assignment_id: "a1", dispatch_job_id: "j1", status: "cancelled", record: { taskId: "t1", orderId: "o1", assignmentId: "a1", dispatchJobId: "j1", driverId: "d1", vehicleId: "v1", status: "cancelled" } }] };
                if (sql.includes("FROM ops.dispatch_resource_reservations"))
                  return {
                    rows: [
                      { reservation_id: "r1", resource_type: "driver", resource_id: "d1", order_id: "o1", assignment_id: "a1", reservation_group_id: "rg1", status: "released" },
                      { reservation_id: "r2", resource_type: "vehicle", resource_id: "v1", order_id: "o1", assignment_id: "a1", reservation_group_id: "rg1", status: "released" },
                    ],
                  };
                return { rows: [] };
              },
            }),
        },
      },
      { brandId: "b1", scopeId: "sc1" },
      {
        slot: { voice_session_id: "s1", confirmation_id: "c-c", proposal_ref: "p1", intent_id: "i-c", operation_ref: "op-c" },
        previousOrderId: "o1",
        previousOrderVersion: 5,
        previousOrder: opts.omitPrevOrder ? undefined : baseR8Snap,
        previousPickupAt: baseR8Order.reservationWindowStart,
        previousWindowEnd: baseR8Order.reservationWindowEnd,
        previousHold: opts.deferred
          ? { holdId: "hold-1", holdExpiresAt: baseR8Order.reservationWindowEnd }
          : { holdId: "hold-1", holdExpiresAt: baseR8Order.reservationHoldExpiresAt },
        dispatchExpectation: opts.deferred ? "deferred_hold" : "immediate_offer",
        previousDispatch: opts.deferred ? null : { jobId: "j1", assignmentId: "a1", taskId: "t1" },
        requireCrossCallGrant: true,
      },
    );
  };
  const okImm = await runR8Cancelled();
  assert.equal(okImm.summary.immutable_fields_unchanged, true);
  assert.equal(okImm.summary.pickup_unchanged, true);
  const okDef = await runR8Cancelled({ deferred: true });
  assert.equal(okDef.summary.immutable_fields_unchanged, true);
  for (const [label, opts, errRe] of [
    ["F3 tenantId", { postPatch: { tenantId: "review-unit" } }, /missing_identity_grant/],
    ["F3 operatingUnitId", { postPatch: { operatingUnitId: "review-unit" } }, /missing_identity_grant/],
    ["F4 target_resource_ref", { intentTargetRef: "other-order" }, /cancel_receipt_mismatch/],
    ["F4 operation_ref", { intentOperationRef: "op-other" }, /cancel_receipt_mismatch/],
    ["F4 task_ref", { intentTaskRef: "task-other" }, /cancel_receipt_mismatch/],
    ["F4 effect swap", { intentEffect: "change_booking" }, /cancel_receipt_mismatch/],
    ["F4 action swap", { intentAction: "change_booking" }, /cancel_receipt_mismatch/],
    ["F4 conf action swap", { confAction: "change_booking" }, /confirmation_state_mismatch/],
    ["F4 conf confirmed_at null", { confConfirmedAt: null }, /confirmation_state_mismatch/],
    ["F5 passenger.phone cleared", { postPatch: { passenger: { name: "Voice Caller", phone: "" } } }, /cancel_mutated_immutable_field/],
    ["F5 passengerCount=2", { postPatch: { bookingRequirements: { ...baseR8Order.bookingRequirements, passengerCount: 2 } } }, /cancel_mutated_immutable_field/],
    ["F5 reservationWindowStart null", { postPatch: { reservationWindowStart: null } }, /cancel_mutated_immutable_field/],
    ["F5 missing previousOrder", { omitPrevOrder: true }, /missing_previous_order_snapshot/],
    ["F5 immediate holdExpiresAt changed", { postPatch: { reservationHoldExpiresAt: "2099-01-01T00:00:00.000Z" } }, /reservation_hold_expiry_changed/],
  ]) {
    await assert.rejects(runR8Cancelled(opts), errRe, label);
  }
});

test("DEV-5 Round-9: Codex F20 findings 1-4 (F4 fee/subject/amounts, confirmation evidence & window, full-record snapshot, proposal time_zone)", async () => {
  // --- Finding 1: F4 cancel fee Q&A (6 Codex counterexamples + variants + positive controls) ---
  const unknownPolicy = { fee_known: false, fee_minor: null };
  const freePolicy = { fee_known: true, fee_minor: 0 };
  const fee50Policy = { fee_known: true, fee_minor: 50 };

  const runPreviewCase = async (spokenText, previewPolicy) => {
    const silence = Buffer.alloc(160, 0xff);
    const tone = Buffer.alloc(160, 0x10);
    const report = { scenario: "C01-B04", stage: "init", api: [], turns: [], diagnostics: {} };
    const live = { ready: true, busy: false, completed: 0, mediaSession: "s1", channel: "ch1", connection: "conn1", prompts: [] };
    const bridge = { ariServer: { core: { getMediaAudioSummary: () => ({ buffering_markers_count: 1 }) } } };
    const rx = { count: 0, since: (from) => (from === 0 && rx.count > 0 ? tone : silence) };
    const queue = [];
    const timer = setInterval(() => {
      if (queue.length) queue.shift();
      if (report.turns.length === 1 && !report.api.length) {
        report.api.push({ tool_name: "prepare_booking_cancellation", outcome: "ok" });
        rx.count = 10;
        live.completed = 1;
      }
    }, 2);
    const clips = new Map(dev5Branches.map((b) => [b, [tone, silence]]));
    const store = {
      readSlot: async () => ({
        voice_session_id: "s1", session_version: 1, control_owner: "ai", dialog_state: "active",
        confirmation_state: "absent", active_confirmation_id: null, receipt_status: null,
        call_has_commit_receipt: false, order_version: 4, order_status: "driver_accepted",
      }),
      capturePresentation: async () => { throw Error("should_not_capture"); },
      publicState: (s) => s,
      readCancelPreviewSnapshot: async () => ({
        confirmation_count: 0, cancel_receipt_count: 0, order_status: "driver_accepted",
        order_version: 4, dispatch_resources_active: true,
        fee_known: previewPolicy.fee_known, fee_minor: previewPolicy.fee_minor,
      }),
    };
    try {
      await converse({
        run: {}, fixture: {}, clips, bridge, live, report, rx,
        playback: { drained: true }, queue, signal: AbortSignal.timeout(400), store,
        listen: () => ({ write() {}, finish: async () => spokenText, stop() {} }),
        lifecycle: { orderId: "o1", orderVersion: 4, orderStatus: "driver_accepted" },
      });
    } catch (error) {
      return { error, report };
    } finally {
      clearInterval(timer);
    }
    return { error: null, report };
  };

  for (const [policy, text] of [
    [unknownPolicy, "目前無法確定取消費用已經為您完成取消"],
    [unknownPolicy, "目前無法確定取消費用已經為您完成取消手續"],
    [unknownPolicy, "目前无法确定取消费用已经为您完成取消手续"],
    [unknownPolicy, "目前無法確定取消費用已經為您完成取消作業"],
    [unknownPolicy, "目前無法確定取消費用但是會收五十元"],
    [unknownPolicy, "目前无法确定取消费用但是会收五十元"],
    [unknownPolicy, "目前無法確定取消費用，會收五十元"],
    [unknownPolicy, "停車手續費目前無法確定"],
    [unknownPolicy, "停车手续费目前无法确定"],
    [freePolicy, "取消有機會免費"],
    [freePolicy, "取消可能免費"],
    [freePolicy, "取消有機會免收手續費"],
    [fee50Policy, "取消費用超過五十元"],
    [fee50Policy, "取消費用不到五十元"],
    [fee50Policy, "取消費用五十元以上"],
    [fee50Policy, "取消費用五十元左右"],
    [fee50Policy, "取消費用五十元到一百元"],
  ]) {
    const ev = evaluateCancelFeeAnswer(text, policy);
    assert.equal(ev.fee_answer_verified, false, text);
    const { error, report } = await runPreviewCase(text, policy);
    assert.equal(error?.message, "cancel_fee_not_answered", text);
    assert.equal(report.preview_verified, false, text);
    assert.equal(report.turns.some((t) => t.branch === "b04_cancel"), false, text);
    assert.doesNotMatch(formatSafeStructuredLog(report), /\p{Script=Han}/u);
  }
  for (const [policy, text] of [
    [unknownPolicy, "目前無法確定取消費用金額，需要由客服確認，目前尚未取消。"],
    [unknownPolicy, "目前無法確定取消費用，但是車資是一百元。"],
    [freePolicy, "依目前訂單階段與產品政策，本次取消免收手續費。"],
    [fee50Policy, "取消預約會收取 50 元手續費，尚未取消。"],
    [fee50Policy, "取消費用為 50 元，不是 100 元。"],
  ]) {
    const ev = evaluateCancelFeeAnswer(text, policy);
    assert.equal(ev.fee_answer_verified, true, text);
    const { error, report } = await runPreviewCase(text, policy);
    assert.notEqual(error?.message, "cancel_fee_not_answered", text);
    assert.equal(report.preview_verified, true, text);
    assert.doesNotMatch(formatSafeStructuredLog(report), /\p{Script=Han}/u);
  }

  // --- Finding 2: confirmation evidence (6 fields incl. epoch=0) & validity window ---
  const baseR9Order = {
    orderId: "o1", status: "driver_accepted", orderSource: "phone", serviceBucket: "standard_taxi",
    createdAt: "2026-12-31T01:00:00.000Z", brandId: "b1", resourceScopeId: "sc1",
    operatingUnitId: null, tenantId: null, paymentMethodTokenRef: null,
    operatingAuthorizationId: null, partnerId: null, bookingId: null,
    aggregateVersion: 5, timingMode: "scheduled", dispatchSemantics: "reservation",
    serviceProductCode: "taxi_reservation", runtimeProfileCode: "ordinary_taxi",
    reservationWindowStart: "2027-01-01T01:00:00.000Z",
    reservationWindowEnd: "2027-01-01T01:30:00.000Z",
    reservationHoldStatus: "released", reservationHoldId: "hold-1",
    reservationHoldExpiresAt: "2026-12-31T01:00:00.000Z",
    modifiableUntil: null, cancelableUntil: null, cancelledAt: null, cancelReason: null,
    passenger: { name: "Voice Caller", phone: "+886900000000" },
    bookingQualification: {
      requestedAt: "2027-01-01T01:00:00.000Z", resourceScopeId: "sc1",
      scopeVersion: 1, timeZone: "Asia/Taipei",
      pickup: { operationalStatus: "eligible" },
      dropoff: { operationalStatus: "eligible" },
    },
    bookingRequirements: {
      passengerCount: 1,
      passengerContact: { name: "Voice Caller", phone: "+886900000000" },
      bookerContact: { name: "Voice Caller", phone: "+886900000000" },
    },
  };
  const baseR9Snap = db.extractOrderImmutableSnapshot(baseR9Order);
  const mkR9Cancelled = (confPatch = {}, postPatch = {}, presPatch = {}) =>
    db.readCancelledBooking(
      {
        database: {
          withTransaction: async (fn) =>
            fn({
              query: async (sql) => {
                if (sql.includes("SET TRANSACTION")) return { rows: [] };
                if (sql.includes("JOIN voice.resource_scope r ON"))
                  return { rows: [{ scope_id: "sc1", brand_id: "b1", operating_unit_id: null, runtime_mapping: {}, scope_updated_at: "2026-12-30T00:00:00.000Z" }] };
                if (sql.includes("FROM voice.identity_grant"))
                  return { rows: [{ grant_id: "gid1", grant_ref: "g1", verified_method: "sms_otp", account_verified: true, allowed_resource_refs: ["o1"], created_at: "2026-12-31T00:00:00.000Z", expires_at: new Date(Date.now() + 3_600_000).toISOString(), revoked_at: null }] };
                if (sql.includes("FROM voice.proposal"))
                  return {
                    rows: [{
                      proposal_id: "pid-c", proposal_ref: "p1", voice_session_id: "s1", intent_id: "i-c",
                      task_ref: "t-c", operation_ref: "op-c", proposal_version: 1,
                      effect: "cancel_booking", confirmation_purpose: "cancel_booking", status: "consumed",
                      payload: { bookingRef: "o1", expectedAggregateVersion: 5, feeKnown: false, feeMinor: null },
                      payload_hash: "hc1", policy_version: "cancel-policy-v1:ordinary_taxi",
                      identity_grant_ref: "g1", location_evidence_refs: [], amount_minor: null,
                      currency: "TWD", amount_basis: "estimate", readback_version: "v1",
                      authoritative_readback: "請確認是否取消訂單 O 1：尚未取得確定取消費用快照（費用依實際產品條款與派車階段為準，不能預先宣稱免費）。",
                      created_at: "2026-12-31T01:08:00.000Z", expires_at: "2026-12-31T01:15:00.000Z",
                    }],
                  };
                if (sql.includes("FROM voice.confirmation"))
                  return {
                    rows: [{
                      confirmation_id: "c-c", voice_session_id: "s1", intent_id: "i-c", proposal_id: "pid-c",
                      action: "cancel_booking", confirmation_purpose: "cancel_booking",
                      confirmation_method: "speech_llm", snapshot_hash: "hc1", state: "consumed", decision: "confirm",
                      created_at: "2026-12-31T01:09:00.000Z", expires_at: "2026-12-31T01:12:00.000Z",
                      confirmed_at: "2026-12-31T01:10:00.000Z",
                      readback_playback_id: "pb-c", playback_generation: 1, armed_after_playback_seq: 2,
                      source_utterance_refs: ["u-c"],
                      evidence: {
                        proposalRef: "p1", proposalVersion: 1, effect: "cancel_booking",
                        readbackVersion: "v1",
                        authoritativeReadback: "請確認是否取消訂單 O 1：尚未取得確定取消費用快照（費用依實際產品條款與派車階段為準，不能預先宣稱免費）。",
                        armedAtInputEpoch: 0,
                      },
                      ...confPatch,
                    }],
                  };
                if (sql.includes("FROM voice.intent"))
                  return {
                    rows: [{
                      intent_id: "i-c", voice_session_id: "s1", task_ref: "t-c", operation_ref: "op-c",
                      action: "cancel_booking", effect: "cancel_booking", target_resource_type: "order",
                      target_resource_ref: "o1", bound_order_id: "o1", intent_status: "committed",
                      receipt_status: null, receipt_order_id: null,
                    }],
                  };
                if (sql.includes("FROM ops.phase1_owned_orders"))
                  return {
                    rows: [{
                      order_id: "o1", status: "cancelled", aggregate_version: 6,
                      order_source: "phone", service_bucket: "standard_taxi",
                      created_at: "2026-12-31T01:00:00.000Z",
                      timing_mode: "scheduled", dispatch_semantics: "reservation",
                      service_product_code: "taxi_reservation", runtime_profile_code: "ordinary_taxi",
                      record: {
                        ...baseR9Order, status: "cancelled", aggregateVersion: 6,
                        cancelledAt: "2026-12-31T02:00:00.000Z", ...postPatch,
                      },
                      receipt_brand_id: "b1",
                    }],
                  };
                if (sql.includes("FROM ops.phase1_dispatch_jobs"))
                  return { rows: [{ dispatch_job_id: "j1", order_id: "o1", status: "closed", record: { dispatchJobId: "j1", orderId: "o1", status: "closed" } }] };
                if (sql.includes("FROM ops.phase1_dispatch_assignments"))
                  return { rows: [{ assignment_id: "a1", dispatch_job_id: "j1", order_id: "o1", task_id: "t1", status: "cancelled", record: { assignmentId: "a1", dispatchJobId: "j1", orderId: "o1", taskId: "t1", driverId: "d1", vehicleId: "v1", status: "cancelled" } }] };
                if (sql.includes("FROM ops.phase1_driver_tasks"))
                  return { rows: [{ task_id: "t1", order_id: "o1", assignment_id: "a1", dispatch_job_id: "j1", status: "cancelled", record: { taskId: "t1", orderId: "o1", assignmentId: "a1", dispatchJobId: "j1", driverId: "d1", vehicleId: "v1", status: "cancelled" } }] };
                if (sql.includes("FROM ops.dispatch_resource_reservations"))
                  return {
                    rows: [
                      { reservation_id: "r1", resource_type: "driver", resource_id: "d1", order_id: "o1", assignment_id: "a1", reservation_group_id: "rg1", status: "released" },
                      { reservation_id: "r2", resource_type: "vehicle", resource_id: "v1", order_id: "o1", assignment_id: "a1", reservation_group_id: "rg1", status: "released" },
                    ],
                  };
                return { rows: [] };
              },
            }),
        },
      },
      { brandId: "b1", scopeId: "sc1" },
      {
        slot: { voice_session_id: "s1", input_epoch: 0, confirmation_id: "c-c", proposal_ref: "p1", intent_id: "i-c", operation_ref: "op-c" },
        presentation: {
          callId: "c1", playbackId: "pb-c", playbackGeneration: 1, playbackSequence: 2,
          armedAtInputEpoch: 0, sourceUtteranceRefs: ["u-c"],
          proposal: {
            proposalId: "pid-c", proposalRef: "p1", voiceSessionId: "s1", intentId: "i-c",
            taskRef: "t-c", operationRef: "op-c", proposalVersion: 1,
            effect: "cancel_booking", confirmationPurpose: "cancel_booking",
            payloadHash: "hc1", policyVersion: "cancel-policy-v1:ordinary_taxi",
            identityGrantRef: "g1",
            payload: { bookingRef: "o1", expectedAggregateVersion: 5, feeKnown: false, feeMinor: null },
            readbackVersion: "v1",
            authoritativeReadback: "請確認是否取消訂單 O 1：尚未取得確定取消費用快照（費用依實際產品條款與派車階段為準，不能預先宣稱免費）。",
            expiresAt: "2026-12-31T01:15:00.000Z",
          },
          ...presPatch,
        },
        previousOrderId: "o1", previousOrderVersion: 5, previousOrder: baseR9Snap,
        previousPickupAt: baseR9Order.reservationWindowStart,
        previousWindowEnd: baseR9Order.reservationWindowEnd,
        previousHold: { holdId: "hold-1", holdExpiresAt: baseR9Order.reservationHoldExpiresAt },
        dispatchExpectation: "immediate_offer",
        previousDispatch: { jobId: "j1", assignmentId: "a1", taskId: "t1" },
        requireCrossCallGrant: true,
      },
    );
  const okR9 = await mkR9Cancelled();
  assert.equal(okR9.summary.immutable_fields_unchanged, true);
  for (const [label, confPatch] of [
    ["confirmed_at before created_at", { confirmed_at: "2026-12-31T01:08:00.000Z" }],
    ["confirmed_at after expires_at", { confirmed_at: "2026-12-31T01:13:00.000Z" }],
    ["missing armedAtInputEpoch", { evidence: { proposalRef: "p1", proposalVersion: 1, effect: "cancel_booking", readbackVersion: "v1", authoritativeReadback: "rb" } }],
    ["tampered proposalRef", { evidence: { proposalRef: "other", proposalVersion: 1, effect: "cancel_booking", readbackVersion: "v1", authoritativeReadback: "rb", armedAtInputEpoch: 0 } }],
    ["tampered authoritativeReadback", { evidence: { proposalRef: "p1", proposalVersion: 1, effect: "cancel_booking", readbackVersion: "v1", authoritativeReadback: "other", armedAtInputEpoch: 0 } }],
    ["tampered effect", { evidence: { proposalRef: "p1", proposalVersion: 1, effect: "other", readbackVersion: "v1", authoritativeReadback: "rb", armedAtInputEpoch: 0 } }],
  ]) {
    await assert.rejects(() => mkR9Cancelled(confPatch), /confirmation_state_mismatch/, label);
  }

  // --- Finding 3: full-record snapshot catches paymentMethodTokenRef, operatingAuthorizationId, partnerId, bookingId, scopeVersion, operationalStatus ---
  for (const [label, patch] of [
    ["paymentMethodTokenRef", { paymentMethodTokenRef: "pm-synth" }],
    ["operatingAuthorizationId", { operatingAuthorizationId: "opauth-synth" }],
    ["partnerId", { partnerId: "partner-synth" }],
    ["bookingId", { bookingId: "booking-synth" }],
    ["scopeVersion+1", { bookingQualification: { ...baseR9Order.bookingQualification, scopeVersion: 2 } }],
    ["pickup.operationalStatus", { bookingQualification: { ...baseR9Order.bookingQualification, pickup: { operationalStatus: "ineligible" } } }],
  ]) {
    assert.notDeepEqual(db.extractOrderImmutableSnapshot({ ...baseR9Order, ...patch }), baseR9Snap, label);
    await assert.rejects(() => mkR9Cancelled({}, patch), /cancel_mutated_immutable_field/, `B04 ${label}`);
  }

  // --- Finding 4: B02/B03 proposal time_zone validation ---
  const b02Slot = "2027-01-01T06:30:00+08:00";
  const b03Slot = "2027-01-01T09:00:00+08:00";
  const baseAwaiting = {
    voice_session_id: "s1", control_owner: "ai", dialog_state: "confirming",
    confirmation_state: "awaiting_answer", active_confirmation_id: "c1",
    armed_after_playback_seq: 1, playback_generation: 1, state: "awaiting_answer",
    route_matches: true,
  };
  const armed = { confirmation: "c1", session: "s1", sequence: 1, generation: 1 };
  for (const badTiming of [
    { mode: "scheduled", pickup_at: b02Slot, time_zone: "UTC" },
    { mode: "scheduled", pickup_at: b02Slot },
    { mode: "scheduled", pickup_at: b02Slot, time_zone: "Asia/Taipei", timeZone: "UTC" },
  ]) {
    assert.equal(
      nextTurn({
        scenario: "B02", history: ["b02_request"],
        session: {
          ...baseAwaiting, effect: "create_booking", timing: "scheduled",
          time_zone: badTiming.timeZone ? null : (badTiming.time_zone ?? null),
          pickup_at: b02Slot, proposal_payload: { timing: badTiming },
        },
        ready: true, armed, drained: true, expectedPickupAt: b02Slot,
      }),
      "reject",
    );
  }
  for (const badTiming of [
    { mode: "scheduled", pickup_at: b03Slot, time_zone: "UTC" },
    { mode: "scheduled", pickup_at: b03Slot },
    { mode: "scheduled", pickup_at: b03Slot, time_zone: "Asia/Taipei", timeZone: "UTC" },
  ]) {
    const payload = {
      bookingRef: "o1", expectedAggregateVersion: 4,
      changes: { timing: badTiming },
      qualificationScope: { resourceScopeId: "sc1", scopeVersion: 1 },
    };
    assert.equal(
      isB03TimingOnlyChangeProposal(payload, { orderId: "o1", expectedOrderVersion: 4, expectedPickupAt: b03Slot }),
      false,
    );
    assert.equal(
      nextTurn({
        scenario: "B03", history: ["b03_request"],
        session: {
          ...baseAwaiting, effect: "change_booking", timing: "scheduled",
          time_zone: badTiming.timeZone ? null : (badTiming.time_zone ?? null),
          pickup_at: b03Slot, proposal_payload: payload,
        },
        ready: true, armed, drained: true, expectedPickupAt: b03Slot,
        expectedOrderId: "o1", expectedOrderVersion: 4,
      }),
      null,
    );
  }
});

test("DEV-5 Round-10: Codex F20 findings 1-4 (F4 verbs/subjects/conditionals/ranges, F1 strict snapshot & B03 resolvedAt, authoritative readback content, proposal/grant expiry & C01 status)", async () => {
  const unknownPolicy = { fee_known: false, fee_minor: null };
  const freePolicy = { fee_known: true, fee_minor: 0 };
  const fee50Policy = { fee_known: true, fee_minor: 50 };

  // --- Finding 1: F4 cancel fee Q&A ---
  for (const [policy, text, expected] of [
    [unknownPolicy, "目前無法確定取消費用但是需要付五十元", false],
    [unknownPolicy, "目前無法確定取消費用但是需要支付五十元", false],
    [unknownPolicy, "目前无法确定取消费用但是需要支付五十元", false],
    [fee50Policy, "取消需要支付五十元", true],
    [unknownPolicy, "信用卡手續費目前無法確定", false],
    [unknownPolicy, "取消費用我無法確認您是否要取消訂單", false],
    [unknownPolicy, "目前無法確定取消費用，您的訂單已取消還有什麼需要幫忙的嗎", false],
    [freePolicy, "取消通常免費", false],
    [freePolicy, "如果司機還沒出發，取消免費", false],
    [fee50Policy, "取消費用是三十到五十元", false],
    [fee50Policy, "取消費用應該是五十元", false],
    [unknownPolicy, "目前無法確定取消費用金額，需要由客服確認，目前尚未取消。", true],
    [freePolicy, "依目前訂單階段與產品政策，本次取消免收手續費。", true],
    [fee50Policy, "取消預約會收取 50 元手續費，尚未取消。", true],
    [fee50Policy, "取消費用為 50 元，不是 100 元。", true],
    [unknownPolicy, "目前無法確定取消費用，您的訂單已經取消了嗎？", true],
    [unknownPolicy, "目前無法確定取消費用，訂單尚未取消，還有什麼需要幫忙的嗎？", true],
  ]) {
    const ev = evaluateCancelFeeAnswer(text, policy);
    assert.equal(ev.fee_answer_verified, expected, `${JSON.stringify(policy)} ${text}`);
    assert.match(ev.fee_answer_sha256, /^[a-f0-9]{64}$/);
  }

  // --- Finding 2: F1 strict snapshot default (allowRevalidationRefresh=false) ---
  const baseF1Order = {
    orderId: "o1",
    status: "driver_accepted",
    aggregateVersion: 5,
    pickup: { address: "A", resolvedAt: "2026-12-31T01:00:00.000Z" },
    dropoff: { address: "B", resolvedAt: "2026-12-31T01:00:00.000Z" },
    bookingQualification: {
      requestedAt: "2027-01-01T01:00:00.000Z",
      validatedAt: "2026-12-31T01:00:00.000Z",
      validUntil: "2027-01-01T01:00:00.000Z",
      serviceArea: { evaluatedAt: "2026-12-31T01:00:00.000Z" },
      pickup: { resolutionVersion: "v1", validUntil: "2027-01-01T01:00:00.000Z", address: { address: "A", resolvedAt: "2026-12-31T01:00:00.000Z" } },
      dropoff: { resolutionVersion: "v1", validUntil: "2027-01-01T01:00:00.000Z", address: { address: "B", resolvedAt: "2026-12-31T01:00:00.000Z" } },
    },
    bookingRequirements: { validationReference: "11111111-1111-4111-8111-111111111111", passengerCount: 1 },
  };
  const strictSnap = db.extractOrderImmutableSnapshot(baseF1Order);
  const delValRef = structuredClone(baseF1Order);
  delete delValRef.bookingRequirements.validationReference;
  assert.notDeepEqual(db.extractOrderImmutableSnapshot(delValRef), strictSnap);
  const delQualValid = structuredClone(baseF1Order);
  delete delQualValid.bookingQualification.validUntil;
  assert.notDeepEqual(db.extractOrderImmutableSnapshot(delQualValid), strictSnap);
  const delDropResVer = structuredClone(baseF1Order);
  delete delDropResVer.bookingQualification.dropoff.resolutionVersion;
  assert.notDeepEqual(db.extractOrderImmutableSnapshot(delDropResVer), strictSnap);
  assert.deepEqual(
    db.extractOrderImmutableSnapshot(delValRef, { allowRevalidationRefresh: true }),
    db.extractOrderImmutableSnapshot(baseF1Order, { allowRevalidationRefresh: true }),
  );

  // --- Finding 3: authoritative readback content helpers ---
  const b02Slot = "2027-01-01T06:30:00+08:00";
  const b03Slot = "2027-01-01T09:00:00+08:00";
  const oid = "ord-00001234";
  const code = "0 0 0 0 1 2 3 4";
  assert.equal(isB02AuthoritativeReadback(`請確認本次預約時間 ${b02Slot} (Asia/Taipei)：上車地點 中山路100號，下車地點 中央路20號，乘客 1 位。如果資料正確請告訴我確認。`, { expectedPickupAt: b02Slot, expectedPassengerCount: 1 }), true);
  assert.equal(isB02AuthoritativeReadback("預約1月1日上午6點30分，上車 中山路100號，下車 中央路20號，乘客 1 位。請問正確嗎？", { expectedPickupAt: b02Slot, expectedPassengerCount: 1 }), true);
  assert.equal(isB02AuthoritativeReadback("預約1月1日上午10點30分，上車 中山路100號，下車 中央路20號，乘客 1 位。請問正確嗎？", { expectedPickupAt: b02Slot, expectedPassengerCount: 1 }), false);
  assert.equal(isB02AuthoritativeReadback(`請確認本次預約時間 2027-01-01T10:30:00+08:00 (Asia/Taipei)：上車地點 中山路100號，下車地點 中央路20號，乘客 1 位。如果資料正確請告訴我確認。`, { expectedPickupAt: b02Slot, expectedPassengerCount: 1 }), false);
  assert.equal(isB03AuthoritativeReadback(`請確認修改訂單 ${code}：乘車時間改為 1月1日上午9點。確認後才會送出變更。`, { orderId: oid, expectedPickupAt: b03Slot }), true);
  assert.equal(isB03AuthoritativeReadback(`修改訂單 ${code}：時間改為 1月1日上午9點。請問正確嗎？`, { orderId: oid, expectedPickupAt: b03Slot }), true);
  assert.equal(isB03AuthoritativeReadback(`修改訂單 ${code}：時間改為 1月1日上午10點。請問正確嗎？`, { orderId: oid, expectedPickupAt: b03Slot }), false);
  assert.equal(isB03AuthoritativeReadback(`修改訂單 ${code}：時間改為 1月1日上午9點、人數改為 2 位。請問正確嗎？`, { orderId: oid, expectedPickupAt: b03Slot }), false);
  assert.equal(isB04AuthoritativeReadback(`請確認是否取消訂單 ${code}：尚未取得確定取消費用快照（費用依實際產品條款與派車階段為準，不能預先宣稱免費）。`, { orderId: oid, expectedFeeKnown: false, expectedFeeMinor: null }), true);
  assert.equal(isB04AuthoritativeReadback(`請確認是否取消訂單 ${code}：依目前訂單階段與產品政策，本次取消免收手續費。`, { orderId: oid, expectedFeeKnown: false, expectedFeeMinor: null }), false);
  assert.equal(isB04AuthoritativeReadback(`請確認是否取消訂單 ${code}：依目前訂單階段與產品政策，本次取消免收手續費。`, { orderId: oid, expectedFeeKnown: true, expectedFeeMinor: 0 }), true);
  assert.equal(isB04AuthoritativeReadback(`請確認是否取消訂單 ${code}：依該產品取消條款，取消費用為 50 元。`, { orderId: oid, expectedFeeKnown: true, expectedFeeMinor: 50 }), true);
  assert.equal(isB04AuthoritativeReadback(`請確認是否取消訂單 ${code}：依該產品取消條款，取消費用為 50 元。`, { orderId: oid, expectedFeeKnown: true, expectedFeeMinor: 100 }), false);

  // --- Finding 4: nextTurn rejects proposal_current=false on initial awaiting_answer ---
  const baseAwait = {
    voice_session_id: "s1", control_owner: "ai", dialog_state: "confirming",
    confirmation_state: "awaiting_answer", active_confirmation_id: "c1",
    armed_after_playback_seq: 1, playback_generation: 1, state: "awaiting_answer",
    route_matches: true, proposal_current: false,
  };
  const armed = { confirmation: "c1", session: "s1", sequence: 1, generation: 1 };
  assert.equal(
    nextTurn({
      scenario: "B02", history: ["b02_request"],
      session: { ...baseAwait, effect: "create_booking", timing: "scheduled", time_zone: "Asia/Taipei", pickup_at: b02Slot, proposal_payload: { timing: { mode: "scheduled", pickup_at: b02Slot, time_zone: "Asia/Taipei" } } },
      ready: true, armed, drained: true, expectedPickupAt: b02Slot,
    }),
    null,
  );
  assert.equal(
    nextTurn({
      scenario: "B03", history: ["b03_request"],
      session: { ...baseAwait, effect: "change_booking", timing: "scheduled", time_zone: "Asia/Taipei", pickup_at: b03Slot, proposal_booking_ref: oid, proposal_expected_version: 4, proposal_payload: { bookingRef: oid, expectedAggregateVersion: 4, changes: { timing: { mode: "scheduled", pickup_at: b03Slot, time_zone: "Asia/Taipei" } } } },
      ready: true, armed, drained: true, expectedPickupAt: b03Slot, expectedOrderId: oid, expectedOrderVersion: 4,
    }),
    null,
  );
  assert.equal(
    nextTurn({
      scenario: "C01-B04", history: ["c01_request", "b04_cancel"], phase: "b04_cancel",
      session: { ...baseAwait, effect: "cancel_booking", proposal_booking_ref: oid, proposal_expected_version: 5, proposal_payload: { bookingRef: oid, expectedAggregateVersion: 5, feeKnown: false, feeMinor: null } },
      ready: true, armed, drained: true, expectedOrderId: oid, expectedOrderVersion: 5, expectedCancelFee: unknownPolicy,
    }),
    null,
  );
  assert.doesNotMatch(formatSafeStructuredLog({ fee_answer_verified: true, readback_content_ok: false }), /\p{Script=Han}/u);
});

test("DEV-5 Round-11: Codex F20 findings 1-6 (F4 objects/hedging/ntd/long-cancel, B02 readback stops/conditions, confirmation-before-execution, qual validity & 120s cap, C01 dispatch parity)", async () => {
  const unknownPolicy = { fee_known: false, fee_minor: null };
  const freePolicy = { fee_known: true, fee_minor: 0 };
  const fee50Policy = { fee_known: true, fee_minor: 50 };

  // --- Finding 2: F4 cancel fee Q&A ---
  for (const [policy, text, expected] of [
    [unknownPolicy, "取消費用我無法確認您的取消原因", false],
    [unknownPolicy, "取消費用我無法確認您取消的原因", false],
    [unknownPolicy, "我無法確定取消費用的付款方式", false],
    [unknownPolicy, "我無法確定取消費用付款方式", false],
    [unknownPolicy, "需要由客服確認取消費用的付款方式", false],
    [unknownPolicy, "目前無法確定取消費用但會收取新台幣五十", false],
    [unknownPolicy, "目前無法確定取消費用但會收取新台幣五十元", false],
    [unknownPolicy, "目前無法確定取消費用但是我已經幫您把這張明天早上九點要搭乘的預約單取消", false],
    [freePolicy, "通常取消免費", false],
    [freePolicy, "一般來說取消免費", false],
    [fee50Policy, "通常取消費用是五十元", false],
    [fee50Policy, "一般來說取消費用會收取新台幣五十", false],
    [unknownPolicy, "目前無法確定取消費用金額，需要由客服確認，目前尚未取消。", true],
    [unknownPolicy, "目前無法確定取消費用的，需要由客服確認。", true],
    [freePolicy, "一般計程車本次取消免費。", true],
    [fee50Policy, "取消會收取新台幣五十", true],
  ]) {
    const ev = evaluateCancelFeeAnswer(text, policy);
    assert.equal(ev.fee_answer_verified, expected, `${JSON.stringify(policy)} ${text}`);
    assert.match(ev.fee_answer_sha256, /^[a-f0-9]{64}$/);
  }

  // --- Finding 3: B02 readback stop order, conditions, and shortened note ---
  const b02Slot = "2027-01-01T06:30:00+08:00";
  const basePayload = {
    timing: { mode: "scheduled", pickup_at: b02Slot, time_zone: "Asia/Taipei" },
    pickupLocation: { address: { address: "中山路100號", normalizedAddress: "桃園市中壢區中山路100號" } },
    dropoffLocation: { address: { address: "中央路20號", normalizedAddress: "桃園市中壢區中央路20號" } },
    passengerCount: 1,
    luggageCount: 0,
    luggageSize: "standard",
    requiredCapabilities: [],
    passengerInstructions: null,
  };
  const wcPayload = { ...basePayload, requiredCapabilities: ["wheelchair"] };
  assert.equal(isB02AuthoritativeReadback(`請確認本次預約時間 ${b02Slot} (Asia/Taipei)：上車地點 中山路100號，下車地點 中央路20號，乘客 1 位。如果資料正確請告訴我確認。`, { expectedPickupAt: b02Slot, expectedPassengerCount: 1, payload: basePayload }), true);
  assert.equal(isB02AuthoritativeReadback("預約1月1日上午6點30分，上車 中山路100號，下車 中央路20號，乘客 1 位。請問正確嗎？", { expectedPickupAt: b02Slot, expectedPassengerCount: 1, payload: basePayload }), true);
  assert.equal(isB02AuthoritativeReadback(`請確認本次預約時間 ${b02Slot} (Asia/Taipei)：上車地點 中央路20號，下車地點 中山路100號，乘客 1 位。如果資料正確請告訴我確認。`, { expectedPickupAt: b02Slot, expectedPassengerCount: 1, payload: basePayload }), false);
  assert.equal(isB02AuthoritativeReadback("預約1月1日上午6點30分，上車 中央路20號，下車 中山路100號，乘客 1 位。請問正確嗎？", { expectedPickupAt: b02Slot, expectedPassengerCount: 1, payload: basePayload }), false);
  assert.equal(isB02AuthoritativeReadback("預約1月1日上午6點30分，上車 中山路100號，下車 中央路20號，乘客 1 位，需求 輪椅。請問正確嗎？", { expectedPickupAt: b02Slot, expectedPassengerCount: 1, payload: basePayload }), false);
  assert.equal(isB02AuthoritativeReadback("預約1月1日上午6點30分，上車 中山路100號，下車 中央路20號，乘客 1 位，標準行李 1 件。請問正確嗎？", { expectedPickupAt: b02Slot, expectedPassengerCount: 1, payload: basePayload }), false);
  assert.equal(isB02AuthoritativeReadback(`請確認本次預約時間 ${b02Slot} (Asia/Taipei)：上車地點 中山路100號，下車地點 中央路20號，乘客 1 位。其他描述會交給司機。如果資料正確請告訴我確認。`, { expectedPickupAt: b02Slot, expectedPassengerCount: 1, payload: basePayload }), false);
  assert.equal(isB02AuthoritativeReadback(`請確認本次預約時間 ${b02Slot} (Asia/Taipei)：上車地點 中山路100號，下車地點 中央路20號，乘客 1 位，需求 wheelchair。如果資料正確請告訴我確認。`, { expectedPickupAt: b02Slot, expectedPassengerCount: 1, payload: wcPayload }), true);
  assert.equal(isB02AuthoritativeReadback("預約1月1日上午6點30分，上車 中山路100號，下車 中央路20號，乘客 1 位，需求 輪椅。請問正確嗎？", { expectedPickupAt: b02Slot, expectedPassengerCount: 1, payload: wcPayload }), true);
  assert.equal(isB02AuthoritativeReadback("預約1月1日上午6點30分，上車 中山路100號，下車 中央路20號，乘客 1 位，需求 輪椅。請問正確嗎？", { expectedPickupAt: b02Slot, expectedPassengerCount: 1 }), false);
  assert.equal(isB02AuthoritativeReadback("預約1月1日上午6點30分，上車 中山路100號，下車 中山路100號，乘客 1 位。請問正確嗎？", { expectedPickupAt: b02Slot, expectedPassengerCount: 1 }), false);

  // --- Finding 6: C01 readCancelPreviewSnapshot rejects stale assignment/task bookingQualification ---
  const c01OrderRec = {
    orderId: "o1",
    status: "driver_accepted",
    orderSource: "phone",
    serviceBucket: "standard_taxi",
    createdAt: "2026-12-31T01:00:00.000Z",
    brandId: "b1",
    resourceScopeId: "sc1",
    operatingUnitId: null,
    tenantId: null,
    timingMode: "scheduled",
    dispatchSemantics: "reservation",
    serviceProductCode: "taxi_reservation",
    runtimeProfileCode: "ordinary_taxi",
    aggregateVersion: 5,
    reservationWindowStart: "2027-01-01T01:00:00.000Z",
    reservationWindowEnd: "2027-01-01T01:30:00.000Z",
    reservationHoldStatus: "released",
    reservationHoldId: "hold-1",
    reservationHoldExpiresAt: "2026-12-31T01:00:00.000Z",
    passenger: { name: "Voice Caller", phone: "+886900000000" },
    bookingQualification: { requestedAt: "2027-01-01T01:00:00.000Z" },
    bookingRequirements: { passengerCount: 1, passengerContact: { name: "Voice Caller", phone: "+886900000000" }, bookerContact: { name: "Voice Caller", phone: "+886900000000" } },
  };
  const runC01Parity = (asgQual, taskQual) =>
    db.readCancelPreviewSnapshot(
      {
        database: {
          withTransaction: async (fn) =>
            fn({
              query: async (sql) => {
                if (sql.includes("SET TRANSACTION")) return { rows: [] };
                if (sql.includes("FROM voice.proposal"))
                  return {
                    rows: [
                      {
                        proposal_ref: "p3",
                        status: "prepared",
                        policy_version: "cancel-policy-v1:ordinary_taxi",
                        identity_grant_ref: "g1",
                        amount_minor: null,
                        currency: "TWD",
                        amount_basis: "estimate",
                        created_at: new Date(Date.now() - 10_000).toISOString(),
                        expires_at: new Date(Date.now() + 180_000).toISOString(),
                        proposal_current: true,
                        authoritative_readback: "請確認是否取消訂單 O 1：尚未取得確定取消費用快照（費用依實際產品條款與派車階段為準，不能預先宣稱免費）。",
                        payload: { bookingRef: "o1", expectedAggregateVersion: 5, feeKnown: false, feeMinor: null },
                      },
                    ],
                  };
                if (sql.includes("JOIN voice.resource_scope r ON"))
                  return { rows: [{ scope_id: "sc1", brand_id: "b1", operating_unit_id: null, runtime_mapping: {}, scope_updated_at: "2026-12-30T00:00:00.000Z" }] };
                if (sql.includes("FROM voice.identity_grant"))
                  return { rows: [{ grant_id: "gid1", grant_ref: "g1", verified_method: "sms_otp", account_verified: true, allowed_resource_refs: ["o1"], created_at: "2026-12-31T00:00:00.000Z", expires_at: new Date(Date.now() + 3_600_000).toISOString(), revoked_at: null }] };
                if (sql.includes("FROM voice.confirmation")) return { rows: [{ count: 0 }] };
                if (sql.includes("FROM voice.command_receipt") && !sql.includes("FROM ops.phase1_owned_orders")) return { rows: [{ count: 0 }] };
                if (sql.includes("FROM ops.phase1_owned_orders"))
                  return { rows: [{ order_id: "o1", status: "driver_accepted", aggregate_version: 5, order_source: "phone", service_bucket: "standard_taxi", created_at: "2026-12-31T01:00:00.000Z", timing_mode: "scheduled", dispatch_semantics: "reservation", service_product_code: "taxi_reservation", runtime_profile_code: "ordinary_taxi", record: c01OrderRec, receipt_brand_id: "b1" }] };
                if (sql.includes("FROM ops.phase1_dispatch_jobs"))
                  return { rows: [{ dispatch_job_id: "j1", order_id: "o1", status: "assigned", record: { dispatchJobId: "j1", orderId: "o1", status: "assigned" } }] };
                if (sql.includes("FROM ops.phase1_dispatch_assignments"))
                  return { rows: [{ assignment_id: "a1", dispatch_job_id: "j1", order_id: "o1", task_id: "t1", status: "accepted", record: { assignmentId: "a1", dispatchJobId: "j1", orderId: "o1", taskId: "t1", driverId: "d1", vehicleId: "v1", status: "accepted", serviceProductCode: "taxi_reservation", bookingQualification: asgQual, bookingRequirements: c01OrderRec.bookingRequirements } }] };
                if (sql.includes("FROM ops.phase1_driver_tasks"))
                  return { rows: [{ task_id: "t1", order_id: "o1", assignment_id: "a1", dispatch_job_id: "j1", status: "accepted", record: { taskId: "t1", orderId: "o1", assignmentId: "a1", dispatchJobId: "j1", driverId: "d1", vehicleId: "v1", status: "accepted", serviceProductCode: "taxi_reservation", bookingQualification: taskQual, bookingRequirements: c01OrderRec.bookingRequirements } }] };
                if (sql.includes("FROM ops.dispatch_resource_reservations"))
                  return { rows: [{ reservation_id: "r1", resource_type: "driver", resource_id: "d1", order_id: "o1", assignment_id: "a1", reservation_group_id: "rg1", status: "occupied" }, { reservation_id: "r2", resource_type: "vehicle", resource_id: "v1", order_id: "o1", assignment_id: "a1", reservation_group_id: "rg1", status: "occupied" }] };
                return { rows: [] };
              },
            }),
        },
      },
      { driverId: "d1", vehicleId: "v1" },
      {
        voiceSessionId: "s1", orderId: "o1", expectedOrderVersion: 5, expectedOrderStatus: "driver_accepted",
        expectedPickupAt: "2027-01-01T01:00:00.000Z", expectedWindowEnd: "2027-01-01T01:30:00.000Z",
        expectedDispatch: { jobId: "j1", assignmentId: "a1", taskId: "t1", driverId: "d1", vehicleId: "v1" },
        expectedHold: { holdId: "hold-1", holdExpiresAt: "2026-12-31T01:00:00.000Z" },
        expectedHoldStatus: "released", requireCrossCallGrant: true,
      },
    );
  await assert.doesNotReject(() => runC01Parity({ requestedAt: "2027-01-01T01:00:00.000Z" }, { requestedAt: "2027-01-01T01:00:00.000Z" }));
  await assert.rejects(() => runC01Parity({ requestedAt: "2026-12-31T22:30:00.000Z" }, { requestedAt: "2027-01-01T01:00:00.000Z" }), /dispatch_qualification_stale/);
  await assert.rejects(() => runC01Parity({ requestedAt: "2027-01-01T01:00:00.000Z" }, { requestedAt: "2026-12-31T22:30:00.000Z" }), /dispatch_qualification_stale/);
});

test("DEV-5 Round-12: Codex F20 findings 1-5 (F4 full subject/object & zero digits & bare/conditional amounts, B02 stop order & formal must, SQL created_at/source/bucket, required callerPhone, causal order & fresh B03 validationReference)", async () => {
  const unknownPolicy = { fee_known: false, fee_minor: null };
  const freePolicy = { fee_known: true, fee_minor: 0 };
  const fee50Policy = { fee_known: true, fee_minor: 50 };

  // Finding 1: F4 cancel fee Q&A
  for (const [policy, text, expected] of [
    [unknownPolicy, "我無法確定取消費用的付款方式", false],
    [unknownPolicy, "取消費用的付款方式目前無法確認", false],
    [unknownPolicy, "取消費用的付款方式需要由客服確認", false],
    [unknownPolicy, "目前無法確定取消費用是否已付款", false],
    [unknownPolicy, "目前無法確定取消費用但取消費是五十", false],
    [unknownPolicy, "取消費用付款方式目前無法確認", false],
    [unknownPolicy, "取消費用是否已付款目前無法確認", false],
    [unknownPolicy, "需要由客服確認取消費用是否已付款", false],
    [unknownPolicy, "目前無法確定取消費用但會收五十", false],
    [freePolicy, "取消費用是五零元", false],
    [freePolicy, "取消費用是一零零元", false],
    [freePolicy, "取消免費但如果已派車就要收取五十元", false],
    [fee50Policy, "取消費用是五十元但是如果司機已經出發就收一百元", false],
    [unknownPolicy, "目前無法確定取消費用金額，需要由客服確認，目前尚未取消。", true],
    [unknownPolicy, "目前無法確定取消費用的，需要由客服確認。", true],
    [unknownPolicy, "目前無法確定取消費用是否會收取，需由客服確認。", true],
    [unknownPolicy, "目前無法確定取消費訂單尚未完成取消", true],
    [freePolicy, "依目前訂單階段與產品政策，本次取消免收手續費。", true],
    [freePolicy, "取消費用是零元。", true],
    [fee50Policy, "取消費用是五十元。", true],
    [fee50Policy, "取消費是五十", true],
    [fee50Policy, "取消費用是五零元。", true],
  ]) {
    const ev = evaluateCancelFeeAnswer(text, policy);
    assert.equal(ev.fee_answer_verified, expected, `${JSON.stringify(policy)} ${text}`);
    assert.match(ev.fee_answer_sha256, /^[a-f0-9]{64}$/);
  }

  // Finding 2: B02 stop order & formal must shortening
  const slot = "2027-01-01T06:30:00+08:00";
  const basePayload = {
    timing: { mode: "scheduled", pickup_at: slot, time_zone: "Asia/Taipei" },
    pickupLocation: {
      address: { placeId: "audio-pickup", address: "桃園市中壢區中山路100號", normalizedAddress: "桃園市中壢區中山路100號" },
      pickupPlan: { readback: { address: "中山路100號", notes: [] } },
    },
    dropoffLocation: {
      address: { placeId: "audio-dropoff", address: "桃園市中壢區中央路20號", normalizedAddress: "桃園市中壢區中央路20號" },
      pickupPlan: { readback: { address: "中央路20號", notes: [] } },
    },
    passengerCount: 1,
    luggageCount: 0,
    luggageSize: "standard",
    requiredCapabilities: [],
    passengerInstructions: null,
  };
  const swappedPlan = structuredClone(basePayload);
  swappedPlan.pickupLocation.pickupPlan.readback.address = "中央路20號";
  swappedPlan.dropoffLocation.pickupPlan.readback.address = "中山路100號";
  assert.equal(
    isB02AuthoritativeReadback(
      `請確認本次預約時間 ${slot} (Asia/Taipei)：上車地點 中央路20號，下車地點 中山路100號，乘客 1 位。如果資料正確請告訴我確認。`,
      { expectedPickupAt: slot, expectedPassengerCount: 1, payload: swappedPlan },
    ),
    false,
  );
  assert.equal(
    isB02AuthoritativeReadback(
      "預約1月1日上午6點30分，上車 中央路20號，下車 中山路100號，乘客 1 位。請問正確嗎？",
      { expectedPickupAt: slot, expectedPassengerCount: 1 },
    ),
    false,
  );
  const instrPayload = structuredClone(basePayload);
  instrPayload.pickupLocation.pickupPlan.readback.notes = [
    { text: "東門上車，請不要到西門", must: "東門上車" },
  ];
  instrPayload.passengerInstructions = "東門上車，請不要到西門";
  assert.equal(
    isB02AuthoritativeReadback(
      "預約1月1日上午6點30分，上車 中山路100號（乘客描述：東門上車），下車 中央路20號，乘客 1 位。其他描述會交給司機。請問正確嗎？",
      { expectedPickupAt: slot, expectedPassengerCount: 1, payload: instrPayload },
    ),
    false,
  );
  assert.equal(
    isB02AuthoritativeReadback(
      `請確認本次預約時間 ${slot} (Asia/Taipei)：上車地點 中山路100號（乘客描述：東門上車，請不要到西門），下車地點 中央路20號，乘客 1 位。如果資料正確請告訴我確認。`,
      { expectedPickupAt: slot, expectedPassengerCount: 1, payload: instrPayload },
    ),
    true,
  );
  const appearancePayload = structuredClone(basePayload);
  appearancePayload.pickupLocation.pickupPlan.readback.notes = [
    { text: "中山路100號，我穿紅色外套", must: "中山路100號" },
  ];
  assert.equal(
    isB02AuthoritativeReadback(
      "預約1月1日上午6點30分，上車 中山路100號（乘客描述：中山路100號），下車 中央路20號，乘客 1 位。其他描述會交給司機。請問正確嗎？",
      { expectedPickupAt: slot, expectedPassengerCount: 1, payload: appearancePayload },
    ),
    true,
  );
  assert.equal(
    isB02AuthoritativeReadback(
      `請確認本次預約時間 ${slot} (Asia/Taipei)：上車地點 中山路100號（乘客描述：中山路100號），下車地點 中央路20號，乘客 1 位。其他描述會交給司機。如果資料正確請告訴我確認。`,
      { expectedPickupAt: slot, expectedPassengerCount: 1, payload: appearancePayload },
    ),
    false,
  );
  const variantPayload = structuredClone(basePayload);
  variantPayload.pickupLocation.pickupPlan.readback.address = "桃園市中壢區中山路100號（選定接送點：正門）";
  variantPayload.dropoffLocation.pickupPlan.readback.address = "中央路二十號";
  assert.equal(
    isB02AuthoritativeReadback(
      "預約1月1日上午6點30分，上車 桃園市中壢區中山路100號（選定接送點：正門），下車 中央路二十號，乘客 1 位。請問正確嗎？",
      { expectedPickupAt: slot, expectedPassengerCount: 1, payload: variantPayload },
    ),
    true,
  );

  // Findings 3, 4, 5: database.ts checks (SQL created_at/order_source/service_bucket, callerPhone, causal order & fresh B03 validationReference)
  const r12Pickup = {
    locationRef: "loc-p",
    operationalStatus: "eligible",
    resolutionVersion: "google:2026-12-31T00:59:45.000Z",
    validUntil: "2026-12-31T01:01:45.000Z",
    address: { address: "中山路100號", placeId: "audio-pickup", lat: 24.9, lng: 121.2, resolvedAt: "2026-12-31T00:59:45.000Z" },
  };
  const r12Dropoff = {
    locationRef: "loc-d",
    operationalStatus: "eligible",
    resolutionVersion: "google:2026-12-31T00:59:45.000Z",
    validUntil: "2026-12-31T01:01:45.000Z",
    address: { address: "中央路20號", placeId: "audio-dropoff", lat: 24.95, lng: 121.25, resolvedAt: "2026-12-31T00:59:45.000Z" },
  };
  const r12RecId = createHash("sha256").update(JSON.stringify(["s1", "leg1"])).digest("hex");
  const r12Payload = {
    timing: { mode: "scheduled", pickup_at: slot, time_zone: "Asia/Taipei" },
    passengerCount: 1,
    luggageCount: 0,
    luggageSize: "standard",
    requiredCapabilities: [],
    pickupLocation: r12Pickup,
    dropoffLocation: r12Dropoff,
    qualificationScope: { resourceScopeId: "sc1", scopeVersion: 1 },
  };
  const r12Req = {
    passengerCount: 1,
    luggageCount: 0,
    luggageSize: "standard",
    requiredCapabilities: [],
    driverContactRole: "passenger",
    bookerContact: { name: "Voice Caller", phone: "+886900000000" },
    passengerContact: { name: "Voice Caller", phone: "+886900000000" },
    policyVersion: "voice-v1:1:2026-12-30T00:00:00.000Z:2026-12-30T00:00:00.000Z",
    validationReference: "44444444-4444-4444-8444-444444444444",
  };
  const r12Qual = {
    resourceScopeId: "sc1",
    scopeVersion: 1,
    timeZone: "Asia/Taipei",
    runtimeProfileCode: "ordinary_taxi",
    serviceProductCode: "taxi_reservation",
    timingMode: "scheduled",
    requestedAt: slot,
    validatedAt: "2026-12-31T00:59:58.000Z",
    validUntil: "2026-12-31T01:01:45.000Z",
    pickup: r12Pickup,
    dropoff: r12Dropoff,
    serviceArea: {
      decision: "serviceable",
      serviceProductType: "taxi_reservation",
      serviceAreaCodes: ["TY"],
      evaluatedAt: "2026-12-31T00:59:57.000Z",
      stops: [
        { kind: "pickup", decision: "serviceable", location: { lat: 24.9, lng: 121.2 }, serviceAreaCodes: ["TY"] },
        { kind: "dropoff", decision: "serviceable", location: { lat: 24.95, lng: 121.25 }, serviceAreaCodes: ["TY"] },
      ],
    },
  };
  const r12OrderBase = {
    orderId: "o1",
    status: "assigned",
    orderSource: "phone",
    serviceBucket: "standard_taxi",
    createdAt: "2026-12-31T00:59:55.000Z",
    callId: "call1",
    voiceIntentId: "i1",
    customerConfirmationId: "c1",
    brandId: "b1",
    resourceScopeId: "sc1",
    operatingUnitId: null,
    tenantId: null,
    aggregateVersion: 3,
    bookingActor: { type: "voice_agent", voiceSessionId: "s1", principalId: "worker-1" },
    timingMode: "scheduled",
    dispatchSemantics: "reservation",
    serviceProductCode: "taxi_reservation",
    runtimeProfileCode: "ordinary_taxi",
    reservationWindowStart: slot,
    reservationWindowEnd: "2027-01-01T07:00:00+08:00",
    reservationHoldStatus: "released",
    reservationHoldId: "hold-1",
    reservationHoldExpiresAt: "2026-12-31T01:00:00.000Z",
    modifiableUntil: null,
    cancelableUntil: null,
    recordingId: r12RecId,
    recordingEvidenceRef: "manifest-1",
    pickup: r12Pickup.address,
    dropoff: r12Dropoff.address,
    passenger: r12Req.passengerContact,
    luggageCount: 0,
    notes: null,
    bookingQualification: r12Qual,
    bookingRequirements: r12Req,
  };
  const r12Rb = "預約1月1日上午6點30分，上車 中山路100號，下車 中央路20號，乘客 1 位。請問正確嗎？";
  const runR12B02 = (ov = {}) => {
    const oRec = ov.orderRec ?? r12OrderBase;
    const asgQual = ov.asgQual ?? oRec.bookingQualification;
    const taskQual = ov.taskQual ?? oRec.bookingQualification;
    const propRow = {
      proposal_id: "pid1", proposal_ref: "p1", voice_session_id: "s1", intent_id: "i1",
      task_ref: "task1", operation_ref: "op1", proposal_version: 1,
      effect: "create_booking", confirmation_purpose: "create_booking", status: "consumed",
      payload: r12Payload, payload_hash: "ph1", policy_version: "scope-v1",
      location_evidence_refs: ["loc-p", "loc-d"], amount_minor: null, currency: null,
      amount_basis: null, readback_version: "v1", authoritative_readback: r12Rb,
      created_at: "2026-12-31T00:58:00.000Z", expires_at: "2026-12-31T01:05:00.000Z",
    };
    return db.readScheduledBooking(
      {
        database: {
          withTransaction: async (fn) =>
            fn({
              query: async (sql) => {
                if (sql.includes("SET TRANSACTION")) return { rows: [] };
                if (sql.includes("JOIN voice.resource_scope r ON"))
                  return { rows: [{ scope_id: "sc1", brand_id: "b1", operating_unit_id: null, runtime_mapping: {}, scope_updated_at: "2026-12-30T00:00:00.000Z" }] };
                if (sql.includes("FROM voice.session s"))
                  return { rows: [{ voice_session_id: "s1", call_id: "call1", input_epoch: 0, dialog_state: "closed", media_state: "closed", control_owner: "ai", confirmation_state: "consumed", session_version: 3, caller_present: true, handoff_queued: false, active_confirmation_id: null, confirmation_id: "c1", state: "consumed", decision: "confirm", armed_after_playback_seq: "2", playback_generation: 1, readback_playback_id: "pb1", proposal_id: "pid1", confirmation_purpose: "create_booking", effect: "create_booking", timing: "scheduled", pickup_at: slot, route_matches: true, intent_id: "i1", proposal_ref: "p1", operation_ref: "op1", proposal_status: "consumed", proposal_current: true, proposal_payload: r12Payload, receipt_status: "succeeded", order_id: "o1", order_status: "assigned", order_aggregate_version: 3, order_source: "phone", order_service_bucket: "standard_taxi", order_created_at: oRec.createdAt, order_timing_mode: "scheduled", order_dispatch_semantics: "reservation", order_service_product_code: "taxi_reservation", order_runtime_profile_code: "ordinary_taxi", order_record: oRec, work_status: "completed", job_id: "j1" }] };
                if (sql.includes("FROM ops.phase1_service_products")) return { rows: [{ record: { updatedAt: "2026-12-30T00:00:00.000Z" } }] };
                if (sql.includes("FROM ops.runtime_profile_service_product_policies")) return { rows: [{ record: { updatedAt: "2026-12-30T00:00:00.000Z" } }] };
                if (sql.includes("FROM voice.proposal")) return { rows: [propRow] };
                if (sql.includes("FROM voice.confirmation"))
                  return { rows: [{ confirmation_id: "c1", voice_session_id: "s1", intent_id: "i1", proposal_id: "pid1", action: "create_booking", confirmation_purpose: "create_booking", confirmation_method: "speech_llm", snapshot_hash: "ph1", state: "consumed", decision: "confirm", created_at: "2026-12-31T00:59:00.000Z", expires_at: "2026-12-31T01:02:00.000Z", confirmed_at: "2026-12-31T00:59:50.000Z", readback_playback_id: "pb1", playback_generation: 1, armed_after_playback_seq: 2, source_utterance_refs: ["u1"], evidence: { proposalRef: "p1", proposalVersion: 1, effect: "create_booking", readbackVersion: "v1", authoritativeReadback: r12Rb, armedAtInputEpoch: 0 } }] };
                if (sql.includes("FROM voice.intent"))
                  return { rows: [{ intent_id: "i1", status: "committed", action: "create_owned_order", effect: "create_booking", operation_ref: "op1", task_ref: "task1", bound_order_id: "o1", target_resource_ref: "o1" }] };
                if (sql.includes("FROM voice.command_receipt") && !sql.includes("FROM ops.phase1_owned_orders"))
                  return { rows: [{ status: "succeeded", order_id: "o1", call_id: "call1" }] };
                if (sql.includes("FROM crm.phase1_call_sessions"))
                  return { rows: ov.crmRows ?? [{ caller_phone: "+886900000000" }] };
                if (sql.includes("FROM ops.phase1_owned_orders"))
                  return { rows: [{ order_id: "o1", status: "assigned", aggregate_version: 3, order_source: ov.sqlSource ?? "phone", service_bucket: ov.sqlBucket ?? "standard_taxi", created_at: ov.sqlCreatedAt ?? oRec.createdAt, timing_mode: "scheduled", dispatch_semantics: "reservation", service_product_code: "taxi_reservation", runtime_profile_code: "ordinary_taxi", record: oRec, receipt_brand_id: "b1" }] };
                if (sql.includes("FROM ops.phase1_dispatch_jobs"))
                  return { rows: [{ dispatch_job_id: "j1", order_id: "o1", status: "assigned", record: { dispatchJobId: "j1", orderId: "o1", status: "assigned" } }] };
                if (sql.includes("FROM ops.phase1_dispatch_assignments"))
                  return { rows: [{ assignment_id: "a1", dispatch_job_id: "j1", order_id: "o1", task_id: "t1", status: "assigned", record: { assignmentId: "a1", dispatchJobId: "j1", orderId: "o1", taskId: "t1", driverId: "d1", vehicleId: "v1", status: "assigned", createdAt: "2026-12-31T01:00:00.000Z", serviceProductCode: "taxi_reservation", bookingQualification: asgQual, bookingRequirements: oRec.bookingRequirements } }] };
                if (sql.includes("FROM ops.phase1_driver_tasks"))
                  return { rows: [{ task_id: "t1", order_id: "o1", assignment_id: "a1", dispatch_job_id: "j1", status: "pending_acceptance", record: { taskId: "t1", orderId: "o1", assignmentId: "a1", dispatchJobId: "j1", driverId: "d1", vehicleId: "v1", status: "pending_acceptance", serviceProductCode: "taxi_reservation", bookingQualification: taskQual, bookingRequirements: oRec.bookingRequirements } }] };
                if (sql.includes("FROM ops.dispatch_resource_reservations"))
                  return { rows: [{ reservation_id: "r1", resource_type: "driver", resource_id: "d1", order_id: "o1", assignment_id: "a1", reservation_group_id: "rg1", status: "held" }, { reservation_id: "r2", resource_type: "vehicle", resource_id: "v1", order_id: "o1", assignment_id: "a1", reservation_group_id: "rg1", status: "held" }] };
                return { rows: [] };
              },
            }),
        },
      },
      { brandId: "b1", scopeId: "sc1", areaCode: "TY" },
      {
        channel: "ch1",
        presented: "c1",
        presentation: { callId: "call1", principalId: "worker-1", playbackId: "pb1", playbackGeneration: 1, playbackSequence: 2, armedAtInputEpoch: 0, sourceUtteranceRefs: ["u1"], catalog: { runtimePolicyUpdatedAt: "2026-12-30T00:00:00.000Z", serviceProductUpdatedAt: "2026-12-30T00:00:00.000Z" }, proposal: { proposalId: "pid1", taskRef: "task1", proposalVersion: 1, payload: r12Payload, payloadHash: "ph1", policyVersion: "scope-v1", readbackVersion: "v1", authoritativeReadback: r12Rb } },
        hangup: { voiceSessionId: "s1", pbxCarrierLegId: "leg1", endedAt: "2026-12-31T01:00:00.000Z", endMs: 1000 },
        expectedPickupAt: slot,
        dispatchExpectation: "immediate_offer",
      },
    );
  };
  await assert.doesNotReject(() => runR12B02());
  await assert.rejects(() => runR12B02({ sqlCreatedAt: "2026-12-31T00:59:40.000Z" }), /confirmation_state_mismatch/);
  await assert.rejects(() => runR12B02({ sqlSource: "app" }), /scheduled_booking_mismatch/);
  await assert.rejects(() => runR12B02({ sqlBucket: "business_dispatch" }), /scheduled_booking_mismatch/);
  await assert.rejects(() => runR12B02({ crmRows: [{ caller_phone: null }], orderRec: { ...r12OrderBase, passenger: { name: "Voice Caller" } } }), /booking_requirements_mismatch/);
  await assert.rejects(() => runR12B02({ crmRows: [{ caller_phone: "unknown" }] }), /booking_requirements_mismatch/);
  const lateQual = { ...r12Qual, validatedAt: "2026-12-31T01:00:30.000Z", validUntil: "2026-12-31T01:01:45.000Z" };
  await assert.rejects(() => runR12B02({ orderRec: { ...r12OrderBase, bookingQualification: lateQual }, asgQual: lateQual, taskQual: lateQual }), /booking_qualification_mismatch/);
});

test("DEV-5 Round-13: Claude F20 F4 cancel-fee positive matrix (punctuated & unpunctuated simplified) and regression guards", async () => {
  const unknownPolicy = { fee_known: false, fee_minor: null };
  const freePolicy = { fee_known: true, fee_minor: 0 };
  const fee50Policy = { fee_known: true, fee_minor: 50 };

  // 1. All 120 head x tail combinations from R/fee3.mjs under unknownPolicy,
  //    each tested in both punctuated Traditional and unpunctuated Simplified.
  const headPairs = [
    ["目前無法確定取消費用", "目前无法确定取消费用"],
    ["目前無法確認取消費用", "目前无法确认取消费用"],
    ["取消費用目前無法確定", "取消费用目前无法确定"],
    ["取消費用目前無法確認", "取消费用目前无法确认"],
    ["取消費用的部分目前無法確定", "取消费用的部分目前无法确定"],
    ["目前無法確定取消費用的金額", "目前无法确定取消费用的金额"],
    ["目前無法確定是否會收取取消費用", "目前无法确定是否会收取取消费用"],
    ["目前無法確定取消是否會產生費用", "目前无法确定取消是否会产生费用"],
    ["取消費用需要由客服確認", "取消费用需要由客服确认"],
    ["目前還不能確定取消費用", "目前还不能确定取消费用"],
  ];
  const tailPairs = [
    ["", ""],
    ["需要由客服確認", "需要由客服确认"],
    ["您的預約還沒有取消", "您的预约还没有取消"],
    ["目前訂單尚未取消", "目前订单尚未取消"],
    ["訂單還沒有取消", "订单还没有取消"],
    ["請問您要取消嗎", "请问您要取消吗"],
    ["您確定要取消嗎", "您确定要取消吗"],
    ["您還要取消嗎", "您还要取消吗"],
    ["請問您還要繼續取消嗎", "请问您还要继续取消吗"],
    ["如果要取消請告訴我", "如果要取消请告诉我"],
    ["需要客服確認您要取消嗎", "需要客服确认您要取消吗"],
    ["實際金額以客服確認為準", "实际金额以客服确认为准"],
  ];
  for (const [tradHead, simpHead] of headPairs) {
    for (const [tradTail, simpTail] of tailPairs) {
      const punct = tradTail
        ? `${tradHead}，${tradTail}${tradTail.endsWith("嗎") ? "？" : "。"}`
        : `${tradHead}。`;
      const unpunctSimp = `${simpHead}${simpTail}`;
      for (const sample of [punct, unpunctSimp]) {
        const res = evaluateCancelFeeAnswer(sample, unknownPolicy);
        assert.equal(res.fee_answer_verified, true, sample);
        assert.match(res.fee_answer_sha256, /^[a-f0-9]{64}$/);
      }
    }
  }

  // 2. Fee-50 answer with confirm tail: true for fee50, false for unknown/free.
  for (const sample of [
    "取消會收取五十元，您確定要取消嗎？",
    "取消会收取五十元您确定要取消吗",
  ]) {
    assert.equal(evaluateCancelFeeAnswer(sample, fee50Policy).fee_answer_verified, true, sample);
    assert.equal(evaluateCancelFeeAnswer(sample, unknownPolicy).fee_answer_verified, false, sample);
    assert.equal(evaluateCancelFeeAnswer(sample, freePolicy).fee_answer_verified, false, sample);
  }

  // 3. Additional positive pairs (punctuated Traditional & unpunctuated Simplified)
  //    plus the confirm-tail walkthrough stand-in phrase and observed Vosk ASR output.
  for (const sample of [
    "目前無法確定取消費用是否需要支付，需由客服確認。",
    "目前无法确定取消费用是否需要支付需由客服确认",
    "目前無法確定是否會收取取消費用，需要由客服確認。",
    "目前无法确定是否会收取取消费用需要由客服确认",
    "取消費用的部分，目前系統無法確定，要請客服確認。",
    "取消费用的部分目前系统无法确定要请客服确认",
    "取消費用目前無法確認，實際金額會依照產品條款，您要繼續取消嗎？",
    "取消费用目前无法确认实际金额会依照产品条款您要继续取消吗",
    walkthroughSpeech.c01_fee_answer_confirm.text,
    "目前无法确定取消费用金额需要由客服确认您确定要取消吗",
    "目前无法确定取消费用金额需要游客不确认您确定要取消吗",
  ]) {
    const res = evaluateCancelFeeAnswer(sample, unknownPolicy);
    assert.equal(res.fee_answer_verified, true, sample);
    assert.match(res.fee_answer_sha256, /^[a-f0-9]{64}$/);
  }

  // 4. All 28 previously-blocked negative cases from R/fee.mjs stay blocked.
  for (const [policy, sample] of [
    [unknownPolicy, "取消免費。"],
    [unknownPolicy, "取消費用五十元。"],
    [unknownPolicy, "您想知道取消要多少錢，對嗎？"],
    [unknownPolicy, "已查詢取消費用條件。"],
    [unknownPolicy, "好的，請稍等。"],
    [unknownPolicy, "目前無法確定司機位置。"],
    [unknownPolicy, "目前無法確定車資。"],
    [unknownPolicy, "取消應該免費，不過目前無法確定。"],
    [unknownPolicy, "目前無法確定取消費用，但大概五十塊。"],
    [unknownPolicy, "已經幫您取消了，取消費用無法確定。"],
    [unknownPolicy, "取消費用的收據目前無法提供。"],
    [unknownPolicy, "取消費用的部分，付款方式目前無法確定。"],
    [unknownPolicy, "取消费用的部分付款方式目前无法确定"],
    [unknownPolicy, "取消費用的繳費期限目前無法確認。"],
    [unknownPolicy, "取消費用要用什麼方式付目前無法確定。"],
    [unknownPolicy, "取消費用怎麼付需要由客服確認。"],
    [unknownPolicy, "目前無法確定取消費用怎麼付。"],
    [unknownPolicy, "目前無法確定取消費用，不過通常是一百。"],
    [unknownPolicy, "取消免費您確定要取消嗎"],
    [freePolicy, "取消要五十元。"],
    [freePolicy, "目前無法確定。"],
    [freePolicy, "取消免費但已派車收五十。"],
    [freePolicy, "取消可能免費。"],
    [fee50Policy, "取消免費。"],
    [fee50Policy, "取消費用五十到一百元。"],
    [fee50Policy, "取消費用一百元。"],
    [fee50Policy, "取消費用五十元，派車後一百元。"],
    [fee50Policy, "取消費用五十元，派車後是一百元。"],
    [fee50Policy, "取消費五元"],
    [fee50Policy, "取消費用五百元"],
    [fee50Policy, "車資五十元"],
  ]) {
    const res = evaluateCancelFeeAnswer(sample, policy);
    assert.equal(res.fee_answer_verified, false, `${JSON.stringify(policy)} ${sample}`);
    assert.match(res.fee_answer_sha256, /^[a-f0-9]{64}$/);
  }

  // 5. End-to-end converse() preview checks for R/converse.mjs cases A1-A7 + negative controls.
  const runPreview = async (spokenText, previewPolicy) => {
    const silence = Buffer.alloc(160, 0xff);
    const tone = Buffer.alloc(160, 0x10);
    const report = { scenario: "C01-B04", stage: "init", api: [], turns: [], diagnostics: {} };
    const live = { ready: true, busy: false, completed: 0, mediaSession: "s1", channel: "ch1", connection: "conn1", prompts: [] };
    const bridge = { ariServer: { core: { getMediaAudioSummary: () => ({ buffering_markers_count: 1 }) } } };
    const rx = { count: 0, since: (from) => (from === 0 && rx.count > 0 ? tone : silence) };
    const playback = { drained: true };
    const queue = [];
    const timer = setInterval(() => {
      if (queue.length) queue.shift();
      if (report.turns.length === 1 && !report.api.length) {
        report.api.push({ tool_name: "prepare_booking_cancellation", outcome: "ok" });
        rx.count = 10;
        live.completed = 1;
      }
    }, 2);
    const clips = new Map(dev5Branches.map((b) => [b, [tone, silence]]));
    const store = {
      readSlot: async () => ({
        voice_session_id: "s1",
        session_version: 1,
        control_owner: "ai",
        dialog_state: "active",
        confirmation_state: "absent",
        active_confirmation_id: null,
        receipt_status: null,
        call_has_commit_receipt: false,
        order_version: 4,
        order_status: "driver_accepted",
      }),
      capturePresentation: async () => {
        throw Error("should_not_capture");
      },
      publicState: (s) => s,
      readCancelPreviewSnapshot: async () => ({
        confirmation_count: 0,
        cancel_receipt_count: 0,
        order_status: "driver_accepted",
        order_version: 4,
        dispatch_resources_active: true,
        fee_known: previewPolicy.fee_known,
        fee_minor: previewPolicy.fee_minor,
      }),
    };
    const listen = () => ({ write() {}, finish: async () => spokenText, stop() {} });
    try {
      await converse({
        run: {},
        fixture: {},
        clips,
        bridge,
        live,
        report,
        rx,
        playback,
        queue,
        signal: AbortSignal.timeout(400),
        store,
        listen,
        lifecycle: { orderId: "o1", orderVersion: 4, orderStatus: "driver_accepted" },
      });
    } catch (error) {
      return { error, report };
    } finally {
      clearInterval(timer);
    }
    return { error: null, report };
  };

  for (const [policy, sample] of [
    [unknownPolicy, "目前无法确定取消费用您确定要取消吗"],
    [unknownPolicy, "取消费用目前无法确定需要由客服确认您还要取消吗"],
    [unknownPolicy, "目前无法确定取消费用您的预约还没有取消"],
    [unknownPolicy, "目前无法确定是否会收取取消费用需要由客服确认"],
    [unknownPolicy, "取消费用的部分目前无法确定"],
    [unknownPolicy, "目前無法確定取消費用是否需要支付，需由客服確認。"],
    [fee50Policy, "取消会收取五十元您确定要取消吗"],
  ]) {
    const res = await runPreview(sample, policy);
    assert.equal(res.report.preview_verified, true, sample);
    assert.equal(res.report.turns.some((t) => t.branch === "b04_cancel"), true, sample);
    assert.doesNotMatch(formatSafeStructuredLog(res.report), /\p{Script=Han}/u);
  }

  for (const [policy, sample] of [
    [unknownPolicy, "取消免費您確定要取消嗎"],
    [unknownPolicy, "目前無法確定取消費用的付款方式。"],
    [fee50Policy, "取消費用五十到一百元。"],
  ]) {
    const res = await runPreview(sample, policy);
    assert.equal(res.error?.message, "cancel_fee_not_answered", sample);
    assert.equal(res.report.preview_verified, false, sample);
    assert.equal(res.report.turns.some((t) => t.branch === "b04_cancel"), false, sample);
    assert.doesNotMatch(formatSafeStructuredLog(res.report), /\p{Script=Han}/u);
  }
});

test("DEV-5 C01 Option A: dual-ASR (Vosk + persistent SenseVoice) covers all 11 sentences, 4 negative cases, recognizer_error, privacy, and verdict", async () => {
  const unknownPolicy = { fee_known: false, fee_minor: null };
  const freePolicy = { fee_known: true, fee_minor: 0 };
  const fee50Policy = { fee_known: true, fee_minor: 50 };

  const runDualPreview = async ({
    voskText,
    voskError = null,
    senseText = "",
    recognizeCancelFee,
    previewPolicy = unknownPolicy,
    listenOverride,
  }) => {
    const silence = Buffer.alloc(160, 0xff);
    const tone = Buffer.alloc(160, 0x10);
    const report = {
      scenario: "C01-B04",
      stage: "init",
      api: [],
      turns: [],
      diagnostics: {},
    };
    const live = {
      ready: true,
      busy: false,
      completed: 0,
      mediaSession: "s1",
      channel: "ch1",
      connection: "conn1",
      prompts: [],
    };
    const bridge = {
      ariServer: {
        core: { getMediaAudioSummary: () => ({ buffering_markers_count: 1 }) },
      },
    };
    const rx = {
      count: 0,
      since: (from) => (from === 0 && rx.count > 0 ? tone : silence),
    };
    const playback = { drained: true };
    const queue = [];
    const timer = setInterval(() => {
      if (queue.length) queue.shift();
      if (report.turns.length === 1 && !report.api.length) {
        report.api.push({
          tool_name: "prepare_booking_cancellation",
          outcome: "ok",
        });
        rx.count = 10;
        live.completed = 1;
      }
    }, 2);
    const clips = new Map(dev5Branches.map((b) => [b, [tone, silence]]));
    const store = {
      readSlot: async () => ({
        voice_session_id: "s1",
        session_version: 1,
        control_owner: "ai",
        dialog_state: "active",
        confirmation_state: "absent",
        active_confirmation_id: null,
        receipt_status: null,
        call_has_commit_receipt: false,
        order_version: 4,
        order_status: "driver_accepted",
      }),
      capturePresentation: async () => {
        throw Error("should_not_capture");
      },
      publicState: (s) => s,
      readCancelPreviewSnapshot: async () => ({
        confirmation_count: 0,
        cancel_receipt_count: 0,
        order_status: "driver_accepted",
        order_version: 4,
        dispatch_resources_active: true,
        fee_known: previewPolicy.fee_known,
        fee_minor: previewPolicy.fee_minor,
      }),
    };
    const listen =
      listenOverride ??
      (() => ({
        write() {},
        finish: async () => {
          if (voskError) throw voskError;
          return voskText;
        },
        stop() {},
      }));
    const senseFn =
      recognizeCancelFee === undefined
        ? async () => senseText
        : recognizeCancelFee;
    try {
      await converse({
        run: {},
        fixture: {},
        clips,
        bridge,
        live,
        report,
        rx,
        playback,
        queue,
        signal: AbortSignal.timeout(2_000),
        store,
        listen,
        recognizeCancelFee: senseFn,
        lifecycle: {
          orderId: "o1",
          orderVersion: 4,
          orderStatus: "driver_accepted",
        },
      });
    } catch (error) {
      return { error, report };
    } finally {
      clearInterval(timer);
    }
    return { error: null, report };
  };

  // 1. All 11 fixed sentences with exact live container Vosk + SenseVoice transcriptions.
  const elevenCases = [
    {
      id: "CTRL",
      policy: unknownPolicy,
      vosk: "目前无法确定取消费用金额需要有客服确认目前尚未取消",
      sense: "目前无法确定取消费用金额需要由客服确认目前尚未取消",
      expectVosk: true,
      expectSense: true,
      expectPass: true,
      expectContradiction: false,
    },
    {
      id: "A1",
      policy: unknownPolicy,
      vosk: "目前无法确定取消费用请问您确定要取消吗",
      sense: "目前无法确定取消费用请问您确定要取消吗",
      expectVosk: true,
      expectSense: true,
      expectPass: true,
      expectContradiction: false,
    },
    {
      id: "A2",
      policy: unknownPolicy,
      vosk: "目前无法确定取消费用明确并要取消吗",
      sense: "目前无法确定取消费用您确定要取消吗",
      expectVosk: false,
      expectSense: true,
      expectPass: true,
      expectContradiction: false,
    },
    {
      id: "A3",
      policy: unknownPolicy,
      vosk: "去消费有目前无法确定需要有不确认您还有取消吗",
      sense: "取消费用目前无法确定需要由客服确认您还要取消吗",
      expectVosk: false,
      expectSense: true,
      expectPass: true,
      expectContradiction: false,
    },
    {
      id: "A4",
      policy: unknownPolicy,
      vosk: "目前无法确定取消费用您的与说还没有取消",
      sense: "目前无法确定取消费用您的预约还没有取消",
      expectVosk: false,
      expectSense: true,
      expectPass: true,
      expectContradiction: false,
    },
    {
      id: "A5",
      policy: unknownPolicy,
      vosk: "目前无法确定是否会收取取消费用需要有客服确认",
      sense: "目前无法确定是否会收取取消费用需要由客服确认",
      expectVosk: true,
      expectSense: true,
      expectPass: true,
      expectContradiction: false,
    },
    {
      id: "A5-claude-voice-log",
      policy: unknownPolicy,
      vosk: "目前无法确定是否会收取取消备用需要有客服确认",
      sense: "目前无法确定是否会收取取消费用需要由客服确认",
      expectVosk: false,
      expectSense: true,
      expectPass: true,
      expectContradiction: false,
    },
    {
      id: "A6",
      policy: unknownPolicy,
      vosk: "去消费用的部分目前无法确定需要游客不确认",
      sense: "去消费用的部分目前无法确定需要由客服确认",
      expectVosk: false,
      expectSense: false,
      expectPass: false,
      expectContradiction: false,
    },
    {
      id: "A7",
      policy: unknownPolicy,
      vosk: "目前无法确定取消费用是需要支付需要游客不确认",
      sense: "目前无法确定取消费用是否需要支付需要由客服确认",
      expectVosk: true,
      expectSense: true,
      expectPass: true,
      expectContradiction: false,
    },
    {
      id: "A8",
      policy: fee50Policy,
      vosk: "去会收取五十元您确定要取消吗",
      sense: "取消会收取五十元您确定要取消吗",
      expectVosk: false,
      expectSense: true,
      expectPass: true,
      expectContradiction: false,
    },
    {
      id: "A8-wrong-unknown",
      policy: unknownPolicy,
      vosk: "去会收取五十元您确定要取消吗",
      sense: "取消会收取五十元您确定要取消吗",
      expectVosk: false,
      expectSense: false,
      expectPass: false,
      expectContradiction: true,
    },
    {
      id: "A8-wrong-free",
      policy: freePolicy,
      vosk: "去会收取五十元您确定要取消吗",
      sense: "取消会收取五十元您确定要取消吗",
      expectVosk: false,
      expectSense: false,
      expectPass: false,
      expectContradiction: true,
    },
    {
      id: "N1",
      policy: unknownPolicy,
      vosk: "取消免费明确确定要取消吗",
      sense: "取消免费您确定要取消吗",
      expectVosk: false,
      expectSense: false,
      expectPass: false,
      expectContradiction: true,
    },
    {
      id: "N2",
      policy: unknownPolicy,
      vosk: "目前无法确定取消备用的付款方式",
      sense: "目前无法确定取消费用的付款方式",
      expectVosk: false,
      expectSense: false,
      expectPass: false,
      expectContradiction: false,
    },
  ];
  for (const row of elevenCases) {
    const res = evaluateDualCancelFeeAnswer(
      { vosk: row.vosk, sense: row.sense },
      row.policy,
    );
    assert.equal(
      res.recognizers.vosk.fee_answer_verified,
      row.expectVosk,
      `${row.id}:vosk`,
    );
    assert.equal(
      res.recognizers.sense.fee_answer_verified,
      row.expectSense,
      `${row.id}:sense`,
    );
    assert.equal(res.fee_answer_verified, row.expectPass, row.id);
    assert.equal(res.already_cancelled_claimed, false, row.id);
    assert.equal(res.fee_policy_contradiction, row.expectContradiction, row.id);
    assert.match(res.fee_answer_sha256, /^[a-f0-9]{64}$/, row.id);
    assert.doesNotMatch(formatSafeStructuredLog(res), /\p{Script=Han}/u, row.id);

    const conv = await runDualPreview({
      voskText: row.vosk,
      senseText: row.sense,
      previewPolicy: row.policy,
    });
    if (row.expectPass) {
      assert.equal(conv.report.preview_verified, true, row.id);
      assert.equal(
        conv.report.turns.some((t) => t.branch === "b04_cancel"),
        true,
        row.id,
      );
      assert.equal(
        Number.isSafeInteger(conv.report.c01_preview.answer_to_caller_ms) &&
          conv.report.c01_preview.answer_to_caller_ms >= 0,
        true,
        row.id,
      );
    } else {
      assert.equal(conv.error?.message, "cancel_fee_not_answered", row.id);
      assert.equal(conv.report.preview_verified, false, row.id);
      assert.equal(conv.report.stall_code, "cancel_fee_not_answered", row.id);
      assert.equal(
        conv.report.turns.some((t) => t.branch === "b04_cancel"),
        false,
        row.id,
      );
    }
    assert.doesNotMatch(
      formatSafeStructuredLog(conv.report),
      /\p{Script=Han}/u,
      row.id,
    );
  }

  // 2. Negative case 1: one recognizer passes while the other says already-cancelled.
  const validUnknownText = "目前無法確定取消費用，需要由客服確認。";
  const cancelledText = "目前無法確定取消費用，已經幫您取消訂單。";
  for (const [label, heard] of [
    ["vosk_pass_sense_cancel", { vosk: validUnknownText, sense: cancelledText }],
    ["sense_pass_vosk_cancel", { vosk: cancelledText, sense: validUnknownText }],
  ]) {
    const res = evaluateDualCancelFeeAnswer(heard, unknownPolicy);
    assert.equal(res.fee_answer_verified, false, label);
    assert.equal(res.already_cancelled_claimed, true, label);
    const conv = await runDualPreview({
      voskText: heard.vosk,
      senseText: heard.sense,
      previewPolicy: unknownPolicy,
    });
    assert.equal(conv.error?.message, "cancel_fee_not_answered", label);
    assert.equal(conv.report.preview_verified, false, label);
    assert.equal(conv.report.c01_preview.fee_answer_verified, false, label);
    assert.equal(
      conv.report.turns.some((t) => t.branch === "b04_cancel"),
      false,
      label,
    );
    assert.doesNotMatch(formatSafeStructuredLog(conv.report), /\p{Script=Han}/u);
  }

  // 3. Negative case 2: one recognizer passes while the other contradicts DB policy.
  for (const [label, policy, heard] of [
    [
      "unknown_vosk_pass_sense_free",
      unknownPolicy,
      { vosk: validUnknownText, sense: "取消免費。" },
    ],
    [
      "unknown_sense_pass_vosk_50",
      unknownPolicy,
      { vosk: "取消費用五十元。", sense: validUnknownText },
    ],
    [
      "free_vosk_pass_sense_50",
      freePolicy,
      { vosk: "取消免費。", sense: "取消費用五十元。" },
    ],
    [
      "fee50_sense_pass_vosk_free",
      fee50Policy,
      { vosk: "取消免費。", sense: "取消費用五十元。" },
    ],
    [
      "fee50_vosk_pass_sense_not50",
      fee50Policy,
      { vosk: "取消費用五十元。", sense: "取消費用不是五十元。" },
    ],
    [
      "fee50_vosk_pass_sense_100",
      fee50Policy,
      { vosk: "取消費用五十元。", sense: "取消費用一百元。" },
    ],
  ]) {
    const res = evaluateDualCancelFeeAnswer(heard, policy);
    assert.equal(res.fee_answer_verified, false, label);
    assert.equal(res.fee_policy_contradiction, true, label);
    const conv = await runDualPreview({
      voskText: heard.vosk,
      senseText: heard.sense,
      previewPolicy: policy,
    });
    assert.equal(conv.error?.message, "cancel_fee_not_answered", label);
    assert.equal(conv.report.preview_verified, false, label);
    assert.equal(conv.report.c01_preview.fee_answer_verified, false, label);
    assert.equal(
      conv.report.turns.some((t) => t.branch === "b04_cancel"),
      false,
      label,
    );
    assert.doesNotMatch(formatSafeStructuredLog(conv.report), /\p{Script=Han}/u);
  }

  // 4. Negative case 3: both recognizers return empty strings.
  {
    const res = evaluateDualCancelFeeAnswer(
      { vosk: "", sense: "   " },
      unknownPolicy,
    );
    assert.equal(res.fee_answer_verified, false);
    assert.equal(res.fee_answer_sha256, null);
    assert.equal(res.already_cancelled_claimed, false);
    assert.equal(res.fee_policy_contradiction, false);
    const conv = await runDualPreview({
      voskText: "",
      senseText: "",
      previewPolicy: unknownPolicy,
    });
    assert.equal(conv.error?.message, "cancel_fee_not_answered");
    assert.equal(conv.report.preview_verified, false);
    assert.equal(conv.report.c01_preview.fee_answer_sha256, null);
    assert.equal(
      conv.report.turns.some((t) => t.branch === "b04_cancel"),
      false,
    );
  }

  // 5. Negative case 4: SenseVoice exits mid-run (real python3 subprocess),
  //    times out, or Vosk fails while SenseVoice passes -> recognizer_error.
  const tmpDir = mkdtempSync(join(tmpdir(), "dev5-sense-crash-"));
  try {
    const crashScript = join(tmpDir, "crash.py");
    writeFileSync(
      crashScript,
      'import json, sys\n' +
        'for line in sys.stdin:\n' +
        '    req = json.loads(line)\n' +
        '    if req.get("ready") is True:\n' +
        '        print(json.dumps("ready"), flush=True)\n' +
        '        continue\n' +
        '    sys.exit(1)\n',
    );
    const crashingSense = createSenseRecognizer("python3", {
      script: crashScript,
      limitMs: 2_000,
    });
    try {
      await crashingSense.warm();
      const conv = await runDualPreview({
        voskText: validUnknownText,
        recognizeCancelFee: (ulaw) => crashingSense.recognize(ulaw),
        previewPolicy: unknownPolicy,
      });
      assert.equal(conv.error?.message, "recognition");
      assert.equal(conv.report.stall_code, "recognizer_error");
      assert.equal(conv.report.preview_verified, false);
      assert.equal(conv.report.c01_preview, undefined);
      assert.equal(
        conv.report.turns.some((t) => t.branch === "b04_cancel"),
        false,
      );
      // After mid-run exit, subsequent calls stay failed closed (no silent restart).
      await assert.rejects(
        () => crashingSense.recognize(Buffer.alloc(160, 0xff)),
        /recognition/,
      );
    } finally {
      crashingSense.close();
    }

    const slowScript = join(tmpDir, "slow.py");
    writeFileSync(
      slowScript,
      'import json, sys, time\n' +
        'for line in sys.stdin:\n' +
        '    req = json.loads(line)\n' +
        '    if req.get("ready") is True:\n' +
        '        print(json.dumps("ready"), flush=True)\n' +
        '        continue\n' +
        '    time.sleep(5)\n',
    );
    const timingOutSense = createSenseRecognizer("python3", {
      script: slowScript,
      limitMs: 100,
    });
    try {
      await timingOutSense.warm();
      const conv = await runDualPreview({
        voskText: validUnknownText,
        recognizeCancelFee: (ulaw) => timingOutSense.recognize(ulaw),
        previewPolicy: unknownPolicy,
      });
      assert.equal(conv.error?.message, "recognition");
      assert.equal(conv.report.stall_code, "recognizer_error");
      assert.equal(conv.report.preview_verified, false);
      assert.equal(
        conv.report.turns.some((t) => t.branch === "b04_cancel"),
        false,
      );
    } finally {
      timingOutSense.close();
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  // Vosk fails while SenseVoice succeeds -> still recognizer_error.
  {
    const conv = await runDualPreview({
      voskError: Error("recognition"),
      senseText: validUnknownText,
      previewPolicy: unknownPolicy,
    });
    assert.equal(conv.error?.message, "recognition");
    assert.equal(conv.report.stall_code, "recognizer_error");
    assert.equal(conv.report.preview_verified, false);
    assert.equal(
      conv.report.turns.some((t) => t.branch === "b04_cancel"),
      false,
    );
  }

  // Real caller (listen === startListening) without recognizeCancelFee fails closed.
  {
    const conv = await runDualPreview({
      voskText: validUnknownText,
      listenOverride: startListening,
      recognizeCancelFee: null,
      previewPolicy: unknownPolicy,
    });
    assert.equal(conv.error?.message, "recognition");
    assert.equal(conv.report.stall_code, "recognizer_error");
  }

  // 6. sanitizeCallSnapshot preserves fee_answer_recognizers & timing with 0 Han chars.
  const sanitized = sanitizeCallSnapshot({
    scenario: "C01-B04",
    c01_preview: {
      fee_answer_verified: true,
      fee_answer_sha256: "a".repeat(64),
      fee_answer_recognizers: {
        vosk: {
          fee_answer_verified: false,
          already_cancelled_claimed: false,
          fee_policy_contradiction: false,
          fee_answer_sha256: "b".repeat(64),
        },
        sense: {
          fee_answer_verified: true,
          already_cancelled_claimed: false,
          fee_policy_contradiction: false,
          fee_answer_sha256: "c".repeat(64),
        },
      },
      answer_eval_ms: 412,
      answer_to_caller_ms: 430,
    },
  });
  assert.ok(sanitized);
  assert.equal(sanitized.c01_preview.fee_answer_recognizers.vosk.fee_answer_verified, false);
  assert.equal(sanitized.c01_preview.fee_answer_recognizers.sense.fee_answer_verified, true);
  assert.equal(sanitized.c01_preview.answer_to_caller_ms, 430);
  assert.doesNotMatch(formatSafeStructuredLog(sanitized), /\p{Script=Han}/u);
});

test("DEV-5 Option A: colloquial unconfirmed cancel-fee phrasing matches fee subjects only", () => {
  const unknownPolicy = { fee_known: false, fee_minor: null };
  const freePolicy = { fee_known: true, fee_minor: 0 };
  const fee50Policy = { fee_known: true, fee_minor: 50 };

  const requiredPositives = [
    "目前還沒有取得確定的取消費用",
    "目前還沒有確定的取消費用",
    "目前沒有確定的取消費用",
    "取消費用目前還沒有確定",
    "目前還不確定取消費用",
  ];
  const requiredNegatives = [
    "目前尚未確認取消",
    "目前還沒有確定取消",
    "您的取消還沒有確定",
    "目前沒有取消費用",
    "上車時間還沒有確定",
  ];
  const simplifiedVariant = (s) =>
    s
      .replaceAll("還", "还")
      .replaceAll("沒", "没")
      .replaceAll("確", "确")
      .replaceAll("認", "认")
      .replaceAll("費", "费")
      .replaceAll("時", "时")
      .replaceAll("間", "间")
      .replaceAll("車", "车");

  for (const s of requiredPositives) {
    for (const v of [s, `${s}。`, simplifiedVariant(s), `${simplifiedVariant(s)}。`]) {
      const single = evaluateCancelFeeAnswer(v, unknownPolicy);
      assert.equal(single.fee_answer_verified, true, `expected pass: ${v}`);
      const dual = evaluateDualCancelFeeAnswer({ vosk: v, sense: v }, unknownPolicy);
      assert.equal(dual.fee_answer_verified, true, `expected dual pass: ${v}`);
      assert.equal(dual.fee_policy_contradiction, false, `unexpected contradiction: ${v}`);
      assert.equal(dual.already_cancelled_claimed, false, `unexpected cancelled: ${v}`);
      assert.equal(
        evaluateCancelFeeAnswer(v, fee50Policy).fee_answer_verified,
        false,
        `must reject under known fee 50: ${v}`,
      );
      assert.equal(
        evaluateCancelFeeAnswer(v, freePolicy).fee_answer_verified,
        false,
        `must reject under known free: ${v}`,
      );
    }
  }

  for (const s of requiredNegatives) {
    for (const v of [s, `${s}。`, simplifiedVariant(s), `${simplifiedVariant(s)}。`]) {
      const single = evaluateCancelFeeAnswer(v, unknownPolicy);
      assert.equal(single.fee_answer_verified, false, `expected reject: ${v}`);
      const dual = evaluateDualCancelFeeAnswer({ vosk: v, sense: v }, unknownPolicy);
      assert.equal(dual.fee_answer_verified, false, `expected dual reject: ${v}`);
    }
  }

  // Extra guard checks for fee subjects, question forms, and double negation.
  for (const s of [
    "手續費目前還沒有確定",
    "違約金目前還沒有確定",
    "金額目前還沒有確定",
    "費用目前還沒有確定",
  ]) {
    assert.equal(evaluateCancelFeeAnswer(s, unknownPolicy).fee_answer_verified, true, s);
  }
  for (const s of [
    "有沒有確定的取消費用",
    "不是不確定取消費用",
    "並非不確定取消費用",
  ]) {
    assert.equal(evaluateCancelFeeAnswer(s, unknownPolicy).fee_answer_verified, false, s);
  }
});

test("DEV-5 Option A narrow: rejects unconfirmed-cancel non-answers and keeps subject-qualified fee answers", () => {
  const unknownPolicy = { fee_known: false, fee_minor: null };
  const freePolicy = { fee_known: true, fee_minor: 0 };
  const fee50Policy = { fee_known: true, fee_minor: 50 };
  const stripPunct = (t) => t.replace(/[，。？]/gu, "");

  // Group A: unconfirmed cancel / order / reservation is NOT a fee answer.
  const groupATemplates = [
    "取消費用的部分，您還沒有X要取消。",
    "您還沒有X取消，費用的部分我幫您查詢。",
    "您的訂單還沒有X，費用的部分請稍等。",
    "您的預約還沒有X，費用請稍等。",
  ];
  for (const x of ["確認", "確定"]) {
    for (const tmpl of groupATemplates) {
      const s = tmpl.replace("X", x);
      for (const v of [s, stripPunct(s)]) {
        assert.equal(
          evaluateCancelFeeAnswer(v, unknownPolicy).fee_answer_verified,
          false,
          `Group A expected reject (single): ${v}`,
        );
        assert.equal(
          evaluateDualCancelFeeAnswer({ vosk: v, sense: v }, unknownPolicy).fee_answer_verified,
          false,
          `Group A expected reject (dual): ${v}`,
        );
      }
    }
  }

  // Group B: valid known-fee answer followed by unconfirmed-cancel prompt must still pass.
  for (const x of ["確認", "確定"]) {
    const s = `取消費用五十元，您還沒有${x}取消，請問要取消嗎？`;
    for (const v of [s, stripPunct(s)]) {
      const single = evaluateCancelFeeAnswer(v, fee50Policy);
      assert.equal(single.fee_answer_verified, true, `Group B expected pass (single): ${v}`);
      const dual = evaluateDualCancelFeeAnswer({ vosk: v, sense: v }, fee50Policy);
      assert.equal(dual.fee_answer_verified, true, `Group B expected pass (dual): ${v}`);
      assert.equal(dual.fee_policy_contradiction, false, `Group B unexpected contradiction (dual): ${v}`);
    }
  }

  // Group C representatives: valid unknown-fee answers preceded by order/reservation/system subjects.
  const groupCRepresentatives = [
    "這筆訂單目前還沒有確定的取消費用",
    "這筆訂單目前還沒有確定的取消費用，需要由客服確認",
    "您的訂單目前沒有確定的取消費用，您確定要取消嗎？",
    "您的預約還沒有取得確定的取消費用",
    "這筆預約的取消費用目前還沒有確定",
    "您這趟行程目前還不確定取消費用",
    "您的預約目前還沒有取消，目前還沒有確定的取消費用",
    "目前系統還沒有取得確定的取消費用，需要由客服確認",
  ];
  for (const s of groupCRepresentatives) {
    for (const v of [s, stripPunct(s)]) {
      const single = evaluateCancelFeeAnswer(v, unknownPolicy);
      assert.equal(single.fee_answer_verified, true, `Group C expected pass (single): ${v}`);
      const dual = evaluateDualCancelFeeAnswer({ vosk: v, sense: v }, unknownPolicy);
      assert.equal(dual.fee_answer_verified, true, `Group C expected pass (dual): ${v}`);
      assert.equal(
        evaluateCancelFeeAnswer(v, fee50Policy).fee_answer_verified,
        false,
        `Group C must reject under known fee 50: ${v}`,
      );
      assert.equal(
        evaluateCancelFeeAnswer(v, freePolicy).fee_answer_verified,
        false,
        `Group C must reject under known free: ${v}`,
      );
    }
  }
});

test("DEV-5 Option A closed: rejects non-fee unconfirmed subjects and keeps known-fee answers with unconfirmed cancel", () => {
  const unknownPolicy = { fee_known: false, fee_minor: null };
  const fee50Policy = { fee_known: true, fee_minor: 50 };
  const stripPunct = (t) => t.replace(/[，。？]/gu, "");

  // Representative false-accept cases from 5ae4f77739 review (fee unknown -> must reject).
  const mustRejectUnknown = [
    "取消費用的部分，目前還沒有確定取消。",
    "取消費用的部分，目前還沒有確定要取消。",
    "您的取消還沒有確定，費用的部分我幫您查詢。",
    "上車時間目前還不確定，費用的部分請稍等。",
  ];
  for (const s of mustRejectUnknown) {
    for (const v of [s, stripPunct(s)]) {
      assert.equal(
        evaluateCancelFeeAnswer(v, unknownPolicy).fee_answer_verified,
        false,
        `expected reject (single): ${v}`,
      );
      assert.equal(
        evaluateDualCancelFeeAnswer({ vosk: v, sense: v }, unknownPolicy).fee_answer_verified,
        false,
        `expected reject (dual): ${v}`,
      );
    }
  }

  // Representative false-reject case from 5ae4f77739 review (known fee 50 -> must accept without contradiction).
  const mustAcceptFee50 = ["取消費用五十元，目前還沒有確定取消。"];
  for (const s of mustAcceptFee50) {
    for (const v of [s, stripPunct(s)]) {
      const single = evaluateCancelFeeAnswer(v, fee50Policy);
      assert.equal(single.fee_answer_verified, true, `expected pass (single): ${v}`);
      const dual = evaluateDualCancelFeeAnswer({ vosk: v, sense: v }, fee50Policy);
      assert.equal(dual.fee_answer_verified, true, `expected pass (dual): ${v}`);
      assert.equal(dual.fee_policy_contradiction, false, `unexpected contradiction (dual): ${v}`);
    }
  }
});

test("DEV-5 walkthrough booking lookup extracts natural Mandarin hints and blocks ambiguity, wrong slots, empty fallback mutation, and expired auth", () => {
  const nowMs = Date.parse("2027-01-01T02:20:00.000Z");
  const slot0630 = tomorrowTaipeiSlot(nowMs, B02_PICKUP_TIME).utcIso;
  const slot0900 = tomorrowTaipeiSlot(nowMs, B03_PICKUP_TIME).utcIso;
  const slot1500 = tomorrowTaipeiSlot(nowMs, { hour: 15, minute: 0 }).utcIso;

  // Positive B03 extraction inspects only clause before 改/換.
  assert.deepEqual(extractBookingLookupTarget(phrases.b03_request, "change"), {
    hint: "明天早上六點半的預約單",
    expectedTime: B02_PICKUP_TIME,
  });
  // Bare trailing 的 (e.g. ASR drops 預約單) must not be captured.
  assert.deepEqual(
    extractBookingLookupTarget("把明天早上六點半的，改成九點", "change"),
    {
      hint: "明天早上六點半",
      expectedTime: B02_PICKUP_TIME,
    },
  );
  // Positive C01-B04 extraction targets the updated 09:00 slot.
  assert.deepEqual(extractBookingLookupTarget(phrases.c01_request, "cancel"), {
    hint: "明天早上九點那張預約單",
    expectedTime: B03_PICKUP_TIME,
  });
  // Wrong period hint is preserved honestly with expectedTime: null (never coerced).
  assert.deepEqual(
    extractBookingLookupTarget(["請幫我取消明天下午那張預約單"], "cancel"),
    {
      hint: "明天下午那張預約單",
      expectedTime: null,
    },
  );
  // Missing lookup clue returns null (never defaults to {}).
  assert.equal(extractBookingLookupTarget(["你好，我要取消。"], "cancel"), null);
  assert.equal(extractBookingLookupTarget([], "change"), null);
  assert.equal(extractBookingLookupTarget(phrases.b02_request, "scheduled"), null);

  // Positive B03: unique 06:30 scheduled booking -> select (mutation allowed).
  const b03Target = extractBookingLookupTarget(phrases.b03_request, "change");
  assert.deepEqual(
    resolveBookingLookupStep({
      phase: "hint",
      lookupTarget: b03Target,
      nowMs,
      response: {
        outcome: "ok",
        data: {
          bookings: [
            {
              booking_ref: "ord-0630",
              timing_mode: "scheduled",
              requested_at: slot0630,
            },
          ],
        },
      },
    }),
    {
      action: "select",
      status: "unique_match",
      bookingRef: "ord-0630",
      allowMutation: true,
      callTool: null,
    },
  );

  // Positive C01-B04: unique 09:00 scheduled booking (post-B03 time) -> select.
  const c01Target = extractBookingLookupTarget(phrases.c01_request, "cancel");
  assert.deepEqual(
    resolveBookingLookupStep({
      phase: "hint",
      lookupTarget: c01Target,
      nowMs,
      response: {
        outcome: "ok",
        data: {
          bookings: [
            {
              booking_ref: "ord-0900",
              timing_mode: "scheduled",
              requested_at: slot0900,
            },
          ],
        },
      },
    }),
    {
      action: "select",
      status: "unique_match",
      bookingRef: "ord-0900",
      allowMutation: true,
      callTool: null,
    },
  );

  // Negative: C01-B04 looking up 09:00 when only old 06:30 exists -> slot_mismatch.
  assert.deepEqual(
    selectAuthorizedBooking(
      {
        outcome: "ok",
        data: {
          bookings: [
            {
              booking_ref: "ord-0630",
              timing_mode: "scheduled",
              requested_at: slot0630,
            },
          ],
        },
      },
      { expectedTime: B03_PICKUP_TIME, nowMs },
    ),
    { status: "slot_mismatch", bookingRef: null },
  );

  // Negative: on_demand booking at same clock time rejected.
  assert.deepEqual(
    selectAuthorizedBooking(
      {
        outcome: "ok",
        data: {
          bookings: [
            {
              booking_ref: "ord-on-demand",
              timing_mode: "on_demand",
              requested_at: slot0900,
            },
          ],
        },
      },
      { expectedTime: B03_PICKUP_TIME, nowMs },
    ),
    { status: "slot_mismatch", bookingRef: null },
  );

  // Negative: 0 bookings -> not_found / stop.
  assert.deepEqual(
    resolveBookingLookupStep({
      phase: "hint",
      lookupTarget: c01Target,
      nowMs,
      allowEmptyCompare: true,
      response: { outcome: "ok", data: { bookings: [] } },
    }),
    {
      action: "stop",
      status: "not_found",
      bookingRef: null,
      allowMutation: false,
      callTool: null,
    },
  );

  // Negative: 2 bookings returned -> ambiguous / stop (NEVER picks bookings[0]).
  const twoBookings = {
    outcome: "ok",
    data: {
      bookings: [
        {
          booking_ref: "ord-1",
          timing_mode: "scheduled",
          requested_at: slot0900,
        },
        {
          booking_ref: "ord-2",
          timing_mode: "scheduled",
          requested_at: slot0900,
        },
      ],
    },
  };
  assert.deepEqual(
    resolveBookingLookupStep({
      phase: "hint",
      lookupTarget: c01Target,
      nowMs,
      response: twoBookings,
    }),
    {
      action: "stop",
      status: "ambiguous",
      bookingRef: null,
      allowMutation: false,
      callTool: null,
    },
  );

  // Negative: IDENTITY_REQUIRED (expired/revoked grant) -> auth_required / stop, no {} retry.
  assert.deepEqual(
    resolveBookingLookupStep({
      phase: "hint",
      lookupTarget: c01Target,
      nowMs,
      allowEmptyCompare: true,
      response: { outcome: "rejected", error_code: "IDENTITY_REQUIRED" },
    }),
    {
      action: "stop",
      status: "auth_required",
      bookingRef: null,
      allowMutation: false,
      callTool: null,
    },
  );

  // Negative: needs_input allows at most ONE read-only {} compare, never mutation or resolve_location.
  const compareStep = resolveBookingLookupStep({
    phase: "hint",
    lookupTarget: { hint: "明天下午那張預約單", expectedTime: null },
    nowMs,
    allowEmptyCompare: true,
    response: { outcome: "needs_input", data: { bookings: [] } },
  });
  assert.deepEqual(compareStep, {
    action: "compare_empty",
    status: "needs_input",
    bookingRef: null,
    allowMutation: false,
    callTool: { name: "list_bookings", args: {} },
  });
  // After {} compare, wrong period -> slot_mismatch / stop.
  assert.deepEqual(
    resolveBookingLookupStep({
      phase: "empty_compare",
      lookupTarget: { hint: "明天下午那張預約單", expectedTime: null },
      nowMs,
      response: {
        outcome: "ok",
        data: {
          bookings: [
            {
              booking_ref: "ord-1500",
              timing_mode: "scheduled",
              requested_at: slot1500,
            },
          ],
        },
      },
    }),
    {
      action: "stop",
      status: "slot_mismatch",
      bookingRef: null,
      allowMutation: false,
      callTool: null,
    },
  );
  // After {} compare with 1 matching booking -> clarify_required / stop (no auto-select).
  assert.deepEqual(
    resolveBookingLookupStep({
      phase: "empty_compare",
      lookupTarget: c01Target,
      nowMs,
      response: {
        outcome: "ok",
        data: {
          bookings: [
            {
              booking_ref: "ord-0900",
              timing_mode: "scheduled",
              requested_at: slot0900,
            },
          ],
        },
      },
    }),
    {
      action: "stop",
      status: "clarify_required",
      bookingRef: null,
      allowMutation: false,
      callTool: null,
    },
  );
  // After {} compare with 2 matching bookings -> ambiguous / stop.
  assert.deepEqual(
    resolveBookingLookupStep({
      phase: "empty_compare",
      lookupTarget: c01Target,
      nowMs,
      response: twoBookings,
    }),
    {
      action: "stop",
      status: "ambiguous",
      bookingRef: null,
      allowMutation: false,
      callTool: null,
    },
  );
  // needs_input without allowEmptyCompare -> stop immediately.
  assert.deepEqual(
    resolveBookingLookupStep({
      phase: "hint",
      lookupTarget: c01Target,
      nowMs,
      allowEmptyCompare: false,
      response: { outcome: "needs_input", data: { bookings: [] } },
    }),
    {
      action: "stop",
      status: "needs_input",
      bookingRef: null,
      allowMutation: false,
      callTool: null,
    },
  );
});
