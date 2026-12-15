import test from "node:test";
import assert from "node:assert/strict";
import {
  profile,
  reserve,
  nextTurn,
  answerQuestion,
  usageSample,
  maxTurns,
} from "./policy.mjs";
import { geocode } from "./maps.mjs";
import { capture } from "./media.mjs";
import { verdict, until } from "./conversation.mjs";
import db from "./database.ts";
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
import { apiEnvironment, checkApiAuth } from "./runtime.mjs";

const apiArgs = {
  run: { runId: "unit", connectionString: "isolated" },
  fixture: { routeProfileVersion: 1 },
  report: { candidate_sha: "a".repeat(40) },
  principal: "unit-principal",
  audience: "https://voice-api.invalid/unit",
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
        codes: ["AuthConfigurationError"],
        issues: [{ code, control: "AUTH_MODE" }],
      },
    });
  }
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
  assert.throws(
    () => nextTurn({ ...args, history: Array(maxTurns).fill("request") }),
    /turn_limit/,
  );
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

test("budget covers failures across runs, never retries or unpriced samples", () => {
  assert.equal(reserve(1, "1"), 1500000);
  assert.equal(reserve("3", "1"), 4500000);
  for (const n of [0, -1, 4, NaN, undefined, "01"])
    assert.throws(() => reserve(n, "1"));
  assert.throws(() => reserve(1, 2));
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
  const r = {
    scenario: "B01",
    turns: [{}, { branch: "confirm" }],
    tx: { audible: 5 },
    rx: { audible: 6, packets: 7 },
    invite: 200,
    bye: 200,
    forwarded: 7,
    booking: {},
    session: { session_sha256: "s" },
    protocol_observed: true,
    playback: {},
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
  for (const change of [
    { booking: null },
    { counts: { ...counts, orders: 0 } },
    { tools: [] },
    { usage: [] },
    { playback: null },
    { bye: 0 },
    { rx: { audible: 0 } },
    { session: { session_sha256: "other" } },
  ])
    assert.equal(verdict({ ...r, ...change }), false);
  const refusal = {
    ...r,
    scenario: "B01-reject",
    turns: [{}, { branch: "reject" }],
    rejection: true,
    booking: null,
    counts: Object.fromEntries(Object.keys(counts).map((k) => [k, 0])),
  };
  assert.equal(verdict(refusal), true);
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
