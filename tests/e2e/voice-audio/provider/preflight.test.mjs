import assert from "node:assert/strict";
import { Socket } from "node:net";
import { after, mock, test } from "node:test";
import { D2_CASE_IDS } from "../../../../tools/voice-d2-live-provider/offline-contract.mjs";
import {
  CONSERVATIVE_PRICING_SCHEDULE,
  EXECUTION_ENVELOPE,
  plannedProviderSessionsForCase,
  reserveRunBudget,
} from "../../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";
import {
  LIVE,
  artifactRef,
  digestBytes,
  fixtureSha256,
  manifestSha256,
} from "../evidence/format.mjs";

// Cover module initialization as well as all requests. Never open a socket.
const offline = () => assert.fail("unexpected network activity");
const fetchGuard = mock.method(globalThis, "fetch", offline);
const socketGuard = mock.method(Socket.prototype, "connect", offline);
after(() => {
  mock.restoreAll();
  assert.equal(fetchGuard.mock.callCount(), 0);
  assert.equal(socketGuard.mock.callCount(), 0);
});
const { preflightProvider, pricingSha256 } = await import("./preflight.mjs");

const id = (label) => digestBytes("fixture:" + label);
const ref = (label) => artifactRef(id(label));
const now = "2026-01-01T12:00:00.000Z";

function proposedRun(cases = ["VA-R03"]) {
  return {
    cases,
    projectIdHash: id("project"),
    runnerIdHash: id("runner"),
    runtimePrincipalHash: id("principal"),
    dataScope: "isolated_synthetic",
    validFrom: "2026-01-01T11:00:00.000Z",
    validUntil: "2026-01-01T13:00:00.000Z",
    scope: {
      candidateSha: "ab".repeat(20),
      candidateIdHash: id("candidate"),
      apiImageDigest: "sha256:" + id("api"),
      workerImageDigest: "sha256:" + id("worker"),
      pbxPackageDigest: "sha256:" + id("pbx"),
      pbxModuleManifest: ref("modules"),
      schemaVersion: "1",
      migrationSha256: id("migration"),
      fixtureSha256,
      dataSha256: id("data"),
      configSha256: id("config"),
      corpusSha256: id("corpus"),
      promptSha256: id("prompt"),
      toolSchemaSha256: id("tools"),
      environment: "isolated_hosted",
      runNamespaceHash: id("namespace"),
      evidenceClass: LIVE,
      provider: "gemini_live",
      model: "gemini-live-2.5-flash-native-audio",
      region: "us-central1",
      protocol: "v1beta1",
      profile: "fixture",
      audioProfile: {
        codec: "PCMU",
        sampleRateHz: 8000,
        channels: 1,
        packetizationMs: 20,
      },
      costCeilingUsdMicros: 1_000_000,
      pricingSha256,
    },
  };
}

// Simulate only the independent controller inputs. Never use this fixture
// to supply a pin, time or approval in the hosted runner.
function simulatedController(run) {
  const receipt = {
    version: 1,
    taskId: "VOICE-E2E-LIVE-PROVIDER-001",
    decision: "approved",
    approverIdHash: id("approver"),
    run: structuredClone(run),
  };
  return {
    now,
    receipt,
    executionAuthorization: artifactRef(manifestSha256(receipt)),
  };
}

function evaluate(run, controller = simulatedController(run), output = []) {
  return preflightProvider({ run, output }, controller);
}

function rejected(result, reason) {
  assert.deepEqual(result, { ok: false, liveAuthorized: false, reason });
}

test("a synthetic Gemini match estimates a live session, never live authorization or evidence", () => {
  const run = proposedRun();
  const controller = simulatedController(run);
  const output = [
    {
      caseId: "VA-R03",
      callIdHash: id("call"),
      providerSessionIdHash: id("session"),
      trace: ref("timeline"),
    },
  ];
  const before = structuredClone({ run, controller, output });
  assert.deepEqual(evaluate(run, controller, output), {
    ok: true,
    liveAuthorized: false,
    reason: null,
    sessions: 1,
    reservedUsdMicros: 73690,
  });
  assert.deepEqual({ run, controller, output }, before);
});

test("OpenAI GA includes compute, TTS and all five R06 sessions", () => {
  const run = proposedRun(["VA-R03", "VA-R06"]);
  Object.assign(run.scope, {
    provider: "openai_realtime",
    model: "gpt-realtime",
    protocol: "ga",
    costCeilingUsdMicros: 5_000_000,
  });
  assert.deepEqual(evaluate(run), {
    ok: true,
    liveAuthorized: false,
    reason: null,
    // R06 has two conversations of 120 s and three answers to transcribe.
    sessions: 6,
    reservedUsdMicros: 1_556_650,
  });
});

test("no request, rate card, ceiling or self-supplied receipt can authorize a run", () => {
  const run = proposedRun();
  const controller = simulatedController(run);
  const request = { run, output: [] };
  rejected(preflightProvider(), "invalid_request");
  rejected(preflightProvider(request), "invalid_authorization");
  rejected(preflightProvider({ ...request, ...controller }), "invalid_request");
  for (const key of ["receipt", "executionAuthorization", "now"]) {
    const incomplete = structuredClone(controller);
    delete incomplete[key];
    rejected(evaluate(run, incomplete), "invalid_authorization");
  }
  for (const key of ["executionAuthorization", "budgetReservation"]) {
    const injected = proposedRun();
    injected.scope[key] = ref("unverified");
    rejected(evaluate(injected), "invalid_request");
  }
});

test("old eight-case and prepared grants, fixtures and denied decisions are not SIP approval", () => {
  const run = proposedRun([...D2_CASE_IDS]);
  for (const changes of [
    { taskId: "VOICE-R03-D2-LIVE-PROVIDER-HARNESS-20261211" },
    { release: "F4" },
    { source: "offline_fixture" },
    { decision: "denied" },
  ]) {
    const controller = simulatedController(run);
    Object.assign(controller.receipt, changes);
    controller.executionAuthorization = artifactRef(
      manifestSha256(controller.receipt),
    );
    rejected(evaluate(run, controller), "invalid_authorization");
  }
});

test("receipt content must match the controller's independent hash and controlled URI", () => {
  const run = proposedRun();
  const controller = simulatedController(run);
  controller.receipt.approverIdHash = id("other");
  rejected(evaluate(run, controller), "authorization_digest_mismatch");
  controller.executionAuthorization.uri = ref("other").uri;
  rejected(evaluate(run, controller), "invalid_authorization");
});

test("required fields cannot be omitted on either side of the comparison", () => {
  const run = proposedRun();
  for (const section of ["run", "scope"]) {
    for (const key of Object.keys(section === "run" ? run : run.scope)) {
      const incomplete = proposedRun();
      delete (section === "run" ? incomplete : incomplete.scope)[key];
      const badRequest = evaluate(incomplete, simulatedController(run));
      const badReceipt = evaluate(run, simulatedController(incomplete));
      assert.equal(badRequest.ok, false, "request " + key);
      assert.equal(badReceipt.ok, false, "receipt " + key);
    }
  }
});

test("a pinned grant binds exact case order and every hosted, data, model, window and cost field", () => {
  const run = proposedRun(["VA-R03", "VA-R06"]);
  const controller = simulatedController(run);
  for (const change of [
    { cases: ["VA-R03"] },
    { cases: ["VA-R06", "VA-R03"] },
    { cases: ["VA-R03", "VA-A04"] },
    { projectIdHash: id("project2") },
    { runnerIdHash: id("runner2") },
    { runtimePrincipalHash: id("principal2") },
    { validFrom: now },
    { validUntil: "2026-01-01T12:30:00.000Z" },
  ]) {
    rejected(
      evaluate({ ...run, ...change }, controller),
      "authorization_scope_mismatch",
    );
  }
  for (const [key, value] of Object.entries({
    candidateSha: "ef".repeat(20),
    runNamespaceHash: id("other"),
    region: "other-region",
    provider: "openai_realtime",
    model: "other-model",
    protocol: "ga",
    profile: "other-profile",
    dataSha256: id("other-data"),
    corpusSha256: id("other-audio"),
    pricingSha256: id("other-pricing"),
    costCeilingUsdMicros: 999_999,
  })) {
    const changed = structuredClone(run);
    changed.scope[key] = value;
    rejected(evaluate(changed, controller), "authorization_scope_mismatch");
  }
});

test("even a matching receipt cannot widen isolation or admit malformed inputs", () => {
  const run = proposedRun();
  for (const change of [
    { cases: [] },
    { cases: ["VA-R03", "VA-R03"] },
    { cases: ["VA-Z99"] },
    { dataScope: "human_consented" },
    { runtimePrincipalHash: "unhashed" },
    { validFrom: "2026-02-30T11:00:00.000Z" },
    { validUntil: "tomorrow" },
  ]) {
    rejected(evaluate({ ...run, ...change }), "invalid_request");
  }
  for (const change of [
    { candidateSha: "ab12345" },
    { environment: "local" },
    { evidenceClass: "D2_sip_audio_deterministic_provider" },
    { evidenceClass: "media_only_deterministic" },
    { evidenceClass: "D2_deterministic_media_only" },
    { provider: "unknown" },
    { costCeilingUsdMicros: "5000000" },
    { costCeilingUsdMicros: -1 },
  ]) {
    rejected(
      evaluate({ ...run, scope: { ...run.scope, ...change } }),
      "invalid_request",
    );
  }
});

test("the controller clock must be canonical and inside [validFrom, validUntil)", () => {
  const run = proposedRun();
  const at = (time) =>
    evaluate(run, { ...simulatedController(run), now: time });
  rejected(at("2026-01-01"), "invalid_authorization");
  rejected(at("2026-01-01T10:59:59.999Z"), "outside_authorization_window");
  assert.equal(at(run.validFrom).ok, true);
  assert.equal(at("2026-01-01T12:59:59.999Z").ok, true);
  rejected(at(run.validUntil), "outside_authorization_window");
  rejected(
    evaluate({ ...run, validUntil: run.validFrom }),
    "outside_authorization_window",
  );
});

test("the approved micro-USD limit includes compute and TTS and cannot exceed the envelope", () => {
  const run = proposedRun();
  run.scope.costCeilingUsdMicros = 73_690;
  assert.equal(evaluate(run).ok, true);
  run.scope.costCeilingUsdMicros--;
  rejected(evaluate(run), "budget_exhausted");
  for (const cap of [0, 5_000_001]) {
    run.scope.costCeilingUsdMicros = cap;
    rejected(evaluate(run), "invalid_cost_ceiling");
  }
  for (const cap of [0.1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    const controller = simulatedController(proposedRun());
    run.scope.costCeilingUsdMicros = cap;
    rejected(evaluate(run, controller), "invalid_request");
  }
});

test("unrecognized pricing, protocol and model combinations fail even with a matching pin", () => {
  for (const change of [
    { pricingSha256: id("other-card") },
    { model: "gpt-realtime" },
    { model: "unknown" },
    { protocol: "ga" },
    { provider: "deterministic" },
  ]) {
    const run = proposedRun();
    Object.assign(run.scope, change);
    rejected(evaluate(run), "budget_unverified");
  }
  const run = proposedRun();
  delete run.scope.pricingSha256;
  rejected(evaluate(run), "budget_unverified");
});

test("compute-only, shared boot, absent TTS, missing prepared quotas and masked omissions fail closed", () => {
  for (const cases of [
    ["VA-B06"],
    ["VA-A04", "VA-A01"],
    ["VA-A01"],
    ["VA-C07"],
    ["VA-G08"],
    ["VA-R06", "VA-B06"],
  ]) {
    rejected(evaluate(proposedRun(cases)), "budget_unverified");
  }
  // All cases together need more Gemini sessions than one run may open.
  rejected(evaluate(proposedRun([...D2_CASE_IDS])), "budget_exhausted");
});

test("sensitive and out-of-scope output is rejected without echoing data or field names", () => {
  const run = proposedRun();
  const controller = simulatedController(run);
  const record = { caseId: "VA-R03", trace: ref("timeline") };
  for (const extra of [
    { caller_phone: "redacted" },
    { raw_audio: "fixture" },
    { transcript: "fixture" },
    { raw_payload: "fixture" },
    { otp: "123456" },
    { address: "synthetic-location" },
    { metadata: [{ api_key: "fixture" }] },
    { callIdHash: "Bearer synthetic_token_0123456789" },
    { providerSessionIdHash: "fixture@example.invalid" },
    { trace: { ...ref("timeline"), uri: "https://example.invalid/audio" } },
    { caseId: "VA-A04" },
    { "untrusted-field-name": "untrusted-value" },
  ]) {
    rejected(
      evaluate(run, controller, [record, { ...record, ...extra }]),
      "unsafe_output",
    );
  }
});

test("unpriced Cloud Run Job regions fail closed even when request and receipt match", async () => {
  const geminiRun = proposedRun();
  geminiRun.scope.costCeilingUsdMicros = 73_690;
  const geminiController = simulatedController(geminiRun);
  assert.deepEqual(evaluate(geminiRun, geminiController), {
    ok: true,
    liveAuthorized: false,
    reason: null,
    sessions: 1,
    reservedUsdMicros: 73_690,
  });

  const driftedGemini = structuredClone(geminiRun);
  driftedGemini.scope.region = "asia-east1";
  rejected(
    evaluate(driftedGemini, geminiController),
    "authorization_scope_mismatch",
  );

  for (const region of [
    "asia-east1",
    "us-east1",
    "europe-west1",
    "global",
    "US-CENTRAL1",
  ]) {
    const unpricedGemini = proposedRun();
    unpricedGemini.scope.region = region;
    rejected(evaluate(unpricedGemini), "budget_unverified");

    const unpricedOpenAi = proposedRun(["VA-R03", "VA-R06"]);
    Object.assign(unpricedOpenAi.scope, {
      provider: "openai_realtime",
      model: "gpt-realtime",
      protocol: "ga",
      region,
    });
    rejected(evaluate(unpricedOpenAi), "budget_unverified");
  }

  const { PRICED_JOB_REGION } = await import("./preflight.mjs");
  assert.equal(PRICED_JOB_REGION, "us-central1");
});

test("standalone and combined VA-R05/VA-R06 price every planned session without masking caps", () => {
  const withProvider = (cases, provider, cap = 1_000_000) => {
    const run = proposedRun(cases);
    if (provider === "openai_realtime") {
      Object.assign(run.scope, {
        provider: "openai_realtime",
        model: "gpt-realtime",
        protocol: "ga",
      });
    }
    run.scope.costCeilingUsdMicros = cap;
    return run;
  };

  assert.deepEqual(evaluate(withProvider(["VA-R05"], "gemini_live", 117_130)), {
    ok: true,
    liveAuthorized: false,
    reason: null,
    sessions: 2,
    reservedUsdMicros: 117_130,
  });
  rejected(
    evaluate(withProvider(["VA-R05"], "gemini_live", 117_129)),
    "budget_exhausted",
  );

  assert.deepEqual(evaluate(withProvider(["VA-R06"], "gemini_live", 334_330)), {
    ok: true,
    liveAuthorized: false,
    reason: null,
    sessions: 5,
    reservedUsdMicros: 334_330,
  });
  rejected(
    evaluate(withProvider(["VA-R06"], "gemini_live", 334_329)),
    "budget_exhausted",
  );

  assert.deepEqual(
    evaluate(withProvider(["VA-R05", "VA-R06"], "gemini_live", 5_000_000)),
    {
      ok: true,
      liveAuthorized: false,
      reason: null,
      sessions: 7,
      reservedUsdMicros: 427_610,
    },
  );
  // 5 + 2 + 1 + 1 = 9 planned Gemini sessions exceeds the 8-session cap.
  rejected(
    evaluate(
      withProvider(
        ["VA-R06", "VA-R05", "VA-R03", "VA-R01"],
        "gemini_live",
        5_000_000,
      ),
    ),
    "budget_exhausted",
  );

  assert.deepEqual(
    evaluate(withProvider(["VA-R05"], "openai_realtime", 1_360_250)),
    {
      ok: true,
      liveAuthorized: false,
      reason: null,
      sessions: 7,
      reservedUsdMicros: 1_360_250,
    },
  );
  assert.deepEqual(
    evaluate(withProvider(["VA-R06"], "openai_realtime", 1_360_250)),
    {
      ok: true,
      liveAuthorized: false,
      reason: null,
      sessions: 5,
      reservedUsdMicros: 1_360_250,
    },
  );
  for (const caseId of ["VA-R05", "VA-R06"]) {
    rejected(
      evaluate(withProvider([caseId], "openai_realtime", 1_360_249)),
      "budget_exhausted",
    );
  }
  // 7 + 5 planned OpenAI sessions exceed the 8-session cap.
  rejected(
    evaluate(withProvider(["VA-R05", "VA-R06"], "openai_realtime", 5_000_000)),
    "budget_exhausted",
  );
});

test("extra judgment or reconnect sessions can never mask unpriced or shared-boot cases", () => {
  const providers = [
    ["gemini_live", "gemini-live-2.5-flash-native-audio", "v1beta1"],
    ["openai_realtime", "gpt-realtime", "ga"],
  ];
  const makeRun = (cases, [provider, model, protocol]) => {
    const run = proposedRun(cases);
    Object.assign(run.scope, {
      provider,
      model,
      protocol,
      costCeilingUsdMicros: 5_000_000,
    });
    return run;
  };

  for (const cases of [
    ["VA-R05", "VA-B06"],
    ["VA-R05", "VA-A01"],
    ["VA-R06", "VA-B06", "VA-A01", "VA-B01"],
    ["VA-R01", "VA-R03", "VA-R05", "VA-A01", "VA-A02", "VA-A04", "VA-A05"],
  ]) {
    rejected(evaluate(makeRun(cases, providers[0])), "budget_unverified");
  }
  for (const cases of [
    ["VA-R05", "VA-B06"],
    ["VA-R05", "VA-A01"],
    D2_CASE_IDS.filter((id) => id !== "VA-R05" && id !== "VA-R06"),
  ]) {
    rejected(evaluate(makeRun(cases, providers[1])), "budget_unverified");
  }

  const universe = [
    "VA-R01",
    "VA-R03",
    "VA-R05",
    "VA-R06",
    "VA-A01",
    "VA-A02",
    "VA-A04",
    "VA-A05",
    "VA-B06",
  ];
  const expectedAccepted = { gemini_live: 95, openai_realtime: 63 };

  for (const entry of providers) {
    const provider = entry[0];
    let accepted = 0;
    for (let mask = 1; mask < 1 << universe.length; mask++) {
      const cases = universe.filter((_, idx) => (mask >> idx) & 1);
      if (cases.length > EXECUTION_ENVELOPE.maxTotalProviderSessions) continue;

      const result = evaluate(makeRun(cases, entry));
      assert.equal(result.liveAuthorized, false);

      const hasUnpricedOrShared =
        cases.includes("VA-A01") || cases.includes("VA-B06");
      if (hasUnpricedOrShared) {
        assert.equal(
          result.ok,
          false,
          `${provider} must reject ${cases.join("+")}`,
        );
        continue;
      }

      const expectedSessions = cases.reduce(
        (sum, caseId) => sum + plannedProviderSessionsForCase(caseId, provider),
        0,
      );
      const officialBudget = reserveRunBudget({
        cases,
        provider,
        pricing: CONSERVATIVE_PRICING_SCHEDULE,
        max_budget_usd: 5,
        dry_run: false,
        includes_tts: true,
      });

      if (expectedSessions > EXECUTION_ENVELOPE.maxTotalProviderSessions) {
        rejected(result, "budget_exhausted");
      } else {
        assert.equal(officialBudget.ok, true);
        assert.deepEqual(result, {
          ok: true,
          liveAuthorized: false,
          reason: null,
          sessions: expectedSessions,
          reservedUsdMicros: Math.round(
            officialBudget.reserved_usd * 1_000_000,
          ),
        });
        accepted++;
      }
    }
    assert.equal(accepted, expectedAccepted[provider]);
  }
});
