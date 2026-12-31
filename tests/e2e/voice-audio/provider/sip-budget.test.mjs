import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { Socket } from "node:net";
import { after, mock, test } from "node:test";
import { resolve } from "node:path";
import { loadCaseMap } from "../case-map/case-map.mjs";
import {
  TRIGGER_CATALOG_VERSION,
  loadTriggers,
} from "../scenario/audio-triggers.mjs";
import {
  plannedProviderSessionsForCase,
  previewBudgetWithReadonlyProbe as preview,
  reserveRunBudget,
} from "../../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";
import { evaluateAllCases } from "../../../../tools/voice-d2-live-provider/scenario-evaluator.mjs";
import {
  DEV4_POLICY as ARI_LOOPBACK_BOOKING_POLICY,
  DEV5_POLICY as DEV5_CANCEL_CHANGE_POLICY,
  profile as FULL_BOOKING_PROFILE,
} from "./full-booking/policy.mjs";
import {
  SIP_BUDGET_SPEC,
  classifySipCatalog,
  inspectSipCase,
  inspectSipCaseDetail,
  providerProtocolLimitForCase,
  scenarioAudioTriggerStatusForCase,
  sipBudgetSpecSha256,
  summarizeSipSmoke,
  syntheticSipBoundContractForCase,
  workerMinimumFloorForCase,
} from "./sip-budget.mjs";

const offline = () => assert.fail("unexpected network activity");
const fetchGuard = mock.method(globalThis, "fetch", offline);
const socketGuard = mock.method(Socket.prototype, "connect", offline);
after(() => {
  mock.restoreAll();
  assert.equal(fetchGuard.mock.callCount(), 0);
  assert.equal(socketGuard.mock.callCount(), 0);
});

const providers = ["gemini_live", "openai_realtime"];
for (const provider of providers) {
  test(
    provider + " counts 86 rows, 77 D2 obligations and keeps 9 out of scope",
    () => {
      const { cases } = loadCaseMap();
      assert.equal(new Set(cases.map((c) => c.case_id)).size, 86);
      const items = cases.map((c) => inspectSipCase(c.case_id, provider));
      assert.equal(items.filter((r) => r.reason === "outside_d2").length, 9);
      assert.equal(items.filter((r) => r.referenceSeconds).length, 7);
      assert.equal(
        items.filter((r) => r.reason === "missing_prepared_quota").length,
        3,
      );
      for (const r of items) {
        assert.equal(r.reservable, false);
        assert.equal(r.liveAuthorized, false);
        assert.equal(r.livePasses, 0);
      }
    },
  );
  test(
    provider +
      " does not use old loopback, boot or prepared allowances for SIP",
    () => {
      for (const [id, reason] of Object.entries({
        "VA-B01": "missing_sip_booking_bounds",
        "VA-A01": "no_independent_boot_budget",
        "VA-C07": "missing_prepared_quota",
        "VA-G08": "missing_prepared_quota",
        "VA-G11": "missing_prepared_quota",
        "VA-B06": "missing_session_plan",
      })) {
        assert.equal(inspectSipCase(id, provider).reason, reason);
        assert.equal(
          preview(["VA-R03", id], provider).reason,
          "budget_unverified",
        );
      }
    },
  );
  test(
    provider + " adds one standard probe and TTS but computes the job once",
    () => {
      const gemini = provider === providers[0];
      const one = preview(["VA-R03"], provider);
      // Integer micros. One 900s job, two separately charged calls and clips.
      const usdMicros = 23850 + 2 * ((gemini ? 43440 : 190000) + 6400);
      assert.deepEqual(one, {
        liveAuthorized: false,
        reason: null,
        sessions: 2,
        usdMicros,
      });
      for (const key of ["VA-R05", "VA-R06"]) {
        const expected = plannedProviderSessionsForCase(key, provider);
        const proposed = preview([key], provider);
        assert.equal(proposed.sessions, expected + 1);
        const units = expected + 1 + (key === "VA-R06" ? 2 : 0);
        assert.equal(
          proposed.usdMicros,
          23850 + units * (gemini ? 43440 : 190000) + 2 * 6400,
        );
      }
    },
  );
  test(
    provider +
      " cannot count the probe as a completed case or change the original calculator",
    () => {
      const args = {
        cases: ["VA-R03"],
        provider,
        includes_tts: true,
        dry_run: false,
      };
      const old = reserveRunBudget(args);
      assert.equal(old.planned_provider_sessions, 1);
      assert.equal(
        reserveRunBudget({ ...args, withReadonlyProbe: true })
          .planned_provider_sessions,
        1,
      );
      assert.equal(preview(args.cases, provider).sessions, 2);
      assert.deepEqual(reserveRunBudget(args), old);
      for (const cases of [
        undefined,
        {},
        [],
        Array(1),
        ["VA-R03", "VA-R03"],
        ["VA-R03", "UNKNOWN"],
      ])
        assert.equal(preview(cases, provider).reason, "budget_unverified");
    },
  );
  test(
    provider +
      " classifies all 86 cases, 77 D2 obligations, protocol limits, and exact refusal reasons",
    () => {
      const isGemini = provider === "gemini_live";
      const report = classifySipCatalog(provider);
      assert.equal(report.ok, true);
      assert.equal(report.liveAuthorized, false);
      assert.equal(report.livePasses, 0);
      assert.equal(report.reservable, false);
      assert.equal(report.specSha256, sipBudgetSpecSha256);
      assert.equal(report.counts.totalCases, 86);
      assert.equal(report.counts.d2Cases, 77);
      assert.equal(report.counts.nonD2Cases, 9);
      assert.equal(report.counts.referencePricedCases, 7);
      assert.equal(report.counts.protocolUnsupportedCases, isGemini ? 2 : 0);
      assert.equal(report.counts.formalEstimableCases, 0);
      assert.equal(report.counts.reservableCases, 0);
      assert.equal(report.counts.smokeSteps, 10);
      assert.equal(report.counts.distinctSmokeD2Cases, 15);
      assert.equal(report.counts.smokeReferencePricedCases, 1);

      const expectedD2ByReason = isGemini
        ? {
            sip_limits_unverified: 5,
            provider_protocol_has_no_arguments_delta: 1,
            provider_responses_not_named: 1,
            missing_prepared_quota: 3,
            no_independent_boot_budget: 1,
            missing_sip_booking_bounds: 1,
            missing_session_plan: 65,
          }
        : {
            sip_limits_unverified: 7,
            missing_prepared_quota: 3,
            no_independent_boot_budget: 1,
            missing_sip_booking_bounds: 1,
            missing_session_plan: 65,
          };
      assert.deepEqual(report.counts.d2ByReason, expectedD2ByReason);
      assert.deepEqual(report.counts.byReason, {
        outside_d2: 9,
        ...expectedD2ByReason,
      });

      for (const entry of report.cases) {
        assert.equal(entry.liveAuthorized, false);
        assert.equal(entry.livePasses, 0);
        assert.equal(entry.reservable, false);
        assert.ok(
          Array.isArray(entry.missingConditions) &&
            entry.missingConditions.length > 0,
          entry.caseId,
        );
      }

      // Codex Finding 2: Gemini VA-R01 must explicitly report
      // provider_protocol_has_no_arguments_delta matching scenario-evaluator.mjs,
      // distinct from OpenAI VA-R01 which still lacks SIP evidence.
      const r01 = inspectSipCaseDetail("VA-R01", provider);
      const r01Eval = evaluateAllCases({
        selectedCases: ["VA-R01"],
        provider,
        dryRun: false,
      })["VA-R01"];
      if (isGemini) {
        assert.equal(
          providerProtocolLimitForCase("VA-R01", provider),
          "provider_protocol_has_no_arguments_delta",
        );
        assert.equal(
          r01.classification.reason,
          "provider_protocol_has_no_arguments_delta",
        );
        assert.equal(r01.classification.reason, r01Eval.reason);
        assert.equal(r01.protocolUnsupported, true);
        assert.ok(
          r01.missingConditions.includes(
            "provider_protocol_has_no_arguments_delta",
          ),
        );
        assert.equal(r01.referenceBreakdown.standaloneUsdMicros, 73_690);
      } else {
        assert.equal(providerProtocolLimitForCase("VA-R01", provider), null);
        assert.equal(r01.classification.reason, "sip_limits_unverified");
        assert.equal(r01.protocolUnsupported, false);
        assert.equal(
          r01.missingConditions.includes(
            "provider_protocol_has_no_arguments_delta",
          ),
          false,
        );
        assert.equal(r01.referenceBreakdown.standaloneUsdMicros, 220_250);
      }

      const r05 = inspectSipCaseDetail("VA-R05", provider);
      if (isGemini) {
        assert.equal(r05.classification.reason, "provider_responses_not_named");
        assert.equal(r05.protocolUnsupported, true);
        assert.ok(
          r05.missingConditions.includes("provider_responses_not_named"),
        );
        assert.ok(
          r05.missingConditions.includes("r05_gemini_readiness_blocked"),
        );
        assert.equal(r05.referenceBreakdown.sessions, 2);
        assert.equal(r05.referenceBreakdown.costUnits, 2);
        assert.equal(r05.referenceBreakdown.reconnectSessions, 0);
        assert.equal(
          r05.referenceBreakdown.confirmationOrTranscriptionSessions,
          1,
        );
      } else {
        assert.equal(r05.classification.reason, "sip_limits_unverified");
        assert.equal(r05.protocolUnsupported, false);
        assert.equal(
          r05.missingConditions.includes("provider_responses_not_named"),
          false,
        );
        assert.equal(
          r05.missingConditions.includes("r05_gemini_readiness_blocked"),
          false,
        );
        assert.equal(r05.referenceBreakdown.sessions, 7);
        assert.equal(r05.referenceBreakdown.costUnits, 7);
        assert.equal(r05.referenceBreakdown.reconnectSessions, 1);
        assert.equal(
          r05.referenceBreakdown.confirmationOrTranscriptionSessions,
          5,
        );
      }

      const r03 = inspectSipCaseDetail("VA-R03", provider);
      assert.equal(r03.classification.reason, "sip_limits_unverified");
      assert.ok(
        r03.missingConditions.includes("sip_dual_readonly_tool_runner"),
      );
      assert.ok(
        r03.missingConditions.includes("l02_probe_is_not_r03_dual_tool"),
      );
      assert.equal(r03.workerMinimumFloor.requiresDualReadonlyTools, true);
      assert.deepEqual(r03.workerMinimumFloor.expectedDualReadonlyTools, [
        "get_booking",
        "search_service_knowledge",
      ]);

      const b01 = inspectSipCaseDetail("VA-B01", provider);
      assert.equal(b01.classification.reason, "missing_sip_booking_bounds");
      assert.ok(
        b01.missingConditions.includes("sip_live_booking_runner_missing"),
      );
      assert.ok(b01.missingConditions.includes("sip_booking_geo_quota_usd"));
      assert.ok(
        b01.missingConditions.includes("sip_booking_recording_consent_bound"),
      );
      assert.equal(b01.workerMinimumFloor.minConversationSessions, 1);
      assert.equal(
        b01.workerMinimumFloor.minConfirmationOrTranscriptionSessions,
        1,
      );
      assert.equal(b01.workerMinimumFloor.requiresGeoQuota, true);
      assert.deepEqual(
        b01.workerMinimumFloor.singleBookingReceiptSteps,
        [2, 3],
      );

      // VA-A02 is schema parity only; must not require confirmation sessions.
      const a02Floor = workerMinimumFloorForCase("VA-A02", provider);
      assert.equal(a02Floor.minConfirmationOrTranscriptionSessions, 0);

      const r06 = inspectSipCaseDetail("VA-R06", provider);
      assert.deepEqual(
        r06.referenceBreakdown.sessionDurationsSeconds,
        [120, 120, 60, 60, 60],
      );
      assert.equal(r06.referenceBreakdown.sessions, 5);
      assert.equal(r06.referenceBreakdown.costUnits, 7);
      assert.equal(r06.referenceBreakdown.audioInputMaxSecondsPerUnit, 20);
      assert.equal(r06.referenceBreakdown.audioOutputMaxSecondsPerUnit, 30);
      assert.equal(r06.referenceBreakdown.ttsMaxChars, 400);
      assert.equal(r06.referenceBreakdown.jobComputeSeconds, 900);
      assert.equal(r06.referenceBreakdown.jobVcpu, 1);
      assert.equal(r06.referenceBreakdown.jobMemoryGib, 1);
    },
  );
  test(
    provider +
      " deduplicates VA-B01 single booking receipt across smoke steps 2 and 3",
    () => {
      const smoke = summarizeSipSmoke(provider);
      assert.equal(smoke.ok, true);
      assert.equal(smoke.liveAuthorized, false);
      assert.equal(smoke.livePasses, 0);
      assert.equal(smoke.reservable, false);
      assert.equal(smoke.stepCount, 10);
      assert.equal(smoke.rawStepD2CaseRefs, 16);
      assert.equal(smoke.distinctD2CaseIds.length, 15);
      assert.equal(smoke.singleBookingReceiptCase, "VA-B01");
      assert.deepEqual(smoke.singleBookingReceiptSteps, [2, 3]);
      assert.equal(smoke.step3AdditionalSessions, 0);
      assert.equal(smoke.step3AdditionalUsdMicros, 0);
      assert.deepEqual(smoke.d1SupportCaseIds, ["VA-R04"]);
      assert.deepEqual(smoke.d2VariantIds, ["d2_api_timeout_fault_variant"]);
      assert.deepEqual(smoke.referencePricedSmokeCaseIds, ["VA-R06"]);
      assert.deepEqual(smoke.reservableSmokeCaseIds, []);
      assert.deepEqual(smoke.byReason, {
        missing_sip_booking_bounds: 1,
        missing_session_plan: 13,
        sip_limits_unverified: 1,
      });
      assert.deepEqual(smoke.steps[0].d2CaseIds, []);
      assert.deepEqual(smoke.steps[1].d2CaseIds, ["VA-B01"]);
      assert.deepEqual(smoke.steps[1].additionalD2CaseIds, ["VA-B01"]);
      assert.equal(smoke.steps[2].reusesBookingReceiptFromStep, 2);
      assert.deepEqual(smoke.steps[2].d2CaseIds, ["VA-B01"]);
      assert.deepEqual(smoke.steps[2].additionalD2CaseIds, []);
      assert.equal(smoke.steps[2].step3AdditionalSessions, 0);
      assert.equal(smoke.steps[2].step3AdditionalUsdMicros, 0);
      assert.deepEqual(smoke.steps[8].d1SupportCaseIds, ["VA-R04"]);
      assert.deepEqual(smoke.steps[8].d2VariantIds, [
        "d2_api_timeout_fault_variant",
      ]);
      assert.equal(inspectSipCase("VA-R04", provider).reason, "outside_d2");
    },
  );
}

test("the probe crosses the eight-connection boundary on a full dispatch", () => {
  const provider = "gemini_live";
  const cases = ["VA-R06", "VA-R03", "VA-R01", "VA-A02"];
  assert.equal(
    reserveRunBudget({ cases, provider, dry_run: false, includes_tts: true })
      .planned_provider_sessions,
    8,
  );
  assert.deepEqual(preview(cases, provider), {
    liveAuthorized: false,
    reason: "session_count_exceeds_envelope",
  });
  assert.equal(preview(cases.slice(0, -1), provider).sessions, 8);
});

test("OpenAI R05 plus R03 plus independent readonly probe requires 9 sessions and is refused", () => {
  const provider = "openai_realtime";
  const cases = ["VA-R05", "VA-R03"];
  assert.equal(
    reserveRunBudget({ cases, provider, dry_run: false, includes_tts: true })
      .planned_provider_sessions,
    8,
  );
  assert.deepEqual(preview(cases, provider), {
    liveAuthorized: false,
    reason: "session_count_exceeds_envelope",
  });
});

test("SIP_BUDGET_SPEC pins limits, runtime bounds, protocol limits, and marks ARI loopback and DEV-5 non-transferable", () => {
  assert.equal(SIP_BUDGET_SPEC.version, 4);
  assert.equal(SIP_BUDGET_SPEC.specId, "voice-sip-budget-v4");
  assert.equal(
    SIP_BUDGET_SPEC.providerOutputPolicy.workerTruncatesProviderOutput,
    false,
  );
  assert.equal(
    SIP_BUDGET_SPEC.providerOutputPolicy.callbackBoundAllowed,
    false,
  );
  assert.equal(
    SIP_BUDGET_SPEC.providerOutputPolicy.requirePerConnectionPlanProof,
    true,
  );
  assert.equal(
    SIP_BUDGET_SPEC.providerOutputPolicy.maxVerifiedSecondsPerConnection,
    600,
  );
  assert.equal(
    SIP_BUDGET_SPEC.providerOutputPolicy.specFloorOutputSecondsPerUnit,
    60,
  );
  const formats = SIP_BUDGET_SPEC.providerOutputPolicy.formatsByProviderAndRole;
  for (const role of [
    "conversation",
    "reconnect",
    "confirmation_or_transcription",
    "recording_consent",
    "probe",
  ]) {
    assert.equal(formats.gemini_live[role].formatId, "gemini_pcm16_24000");
    assert.equal(
      formats.gemini_live[role].wireMimeType,
      "audio/pcm;rate=24000",
    );
    assert.equal(formats.gemini_live[role].bytesPerSecond, 48000);
    assert.equal(formats.gemini_live[role].bytesPerSample, 2);
    assert.equal(formats.gemini_live[role].producesAudioOutput, true);
  }
  for (const role of [
    "conversation",
    "reconnect",
    "recording_consent",
    "probe",
  ]) {
    assert.equal(
      formats.openai_realtime[role].formatId,
      "openai_g711_ulaw_8000",
    );
    assert.equal(formats.openai_realtime[role].wireMimeType, "audio/pcmu");
    assert.equal(formats.openai_realtime[role].bytesPerSecond, 8000);
    assert.equal(formats.openai_realtime[role].bytesPerSample, 1);
    assert.equal(formats.openai_realtime[role].producesAudioOutput, true);
  }
  assert.equal(
    formats.openai_realtime.confirmation_or_transcription.formatId,
    "openai_transcription_only",
  );
  assert.equal(
    formats.openai_realtime.confirmation_or_transcription.bytesPerSecond,
    0,
  );
  assert.equal(
    formats.openai_realtime.confirmation_or_transcription.producesAudioOutput,
    false,
  );
  assert.match(SIP_BUDGET_SPEC.audioManifestSha256, /^[a-f0-9]{64}$/u);
  assert.deepEqual(SIP_BUDGET_SPEC.computeEnvelopeFloors, {
    jobMaxSeconds: 900,
    jobVcpu: 1,
    jobMemoryGib: 1,
  });
  assert.deepEqual(SIP_BUDGET_SPEC.sessionDurationFloors, {
    standardSeconds: 60,
    vaR06ConversationSeconds: 120,
    vaR06ReconnectSeconds: 120,
    confirmationOrTranscriptionSeconds: 60,
    recordingConsentSeconds: 60,
  });
  assert.match(sipBudgetSpecSha256, /^[a-f0-9]{64}$/u);
  assert.equal(SIP_BUDGET_SPEC.perRunCapUsdMicros, 5_000_000);
  assert.equal(SIP_BUDGET_SPEC.totalCapUsdMicros, 20_000_000);
  assert.equal(SIP_BUDGET_SPEC.maxTotalProviderSessions, 8);
  assert.equal(
    SIP_BUDGET_SPEC.readonlyProbePolicy.countsAsCatalogueCase,
    false,
  );
  assert.equal(SIP_BUDGET_SPEC.readonlyProbePolicy.reusesCaseConnection, false);
  assert.equal(SIP_BUDGET_SPEC.readonlyProbePolicy.pricesComputeTwice, false);
  assert.equal(
    SIP_BUDGET_SPEC.workerRuntimeBounds.recovery.maxReconnectsPerCall,
    2,
  );
  assert.deepEqual(
    SIP_BUDGET_SPEC.workerRuntimeBounds.recovery.backoffMs,
    [250, 500],
  );
  assert.equal(
    SIP_BUDGET_SPEC.workerRuntimeBounds.confirmationDecision
      .maxConfirmationFailuresPerProposal,
    3,
  );
  assert.equal(
    SIP_BUDGET_SPEC.workerRuntimeBounds.recordingConsent
      .spokenAttemptCountBoundedInWorker,
    false,
  );
  assert.equal(
    SIP_BUDGET_SPEC.workerRuntimeBounds.composeReadonlyCanary.satisfiesVaR03,
    false,
  );
  assert.equal(
    SIP_BUDGET_SPEC.workerRuntimeBounds.composeBookingDriver
      .liveProviderBookingWired,
    false,
  );
  assert.equal(
    SIP_BUDGET_SPEC.providerProtocolLimits.gemini_live["VA-R01"].reason,
    "provider_protocol_has_no_arguments_delta",
  );
  assert.equal(
    SIP_BUDGET_SPEC.providerProtocolLimits.gemini_live["VA-R05"].reason,
    "provider_responses_not_named",
  );
  assert.deepEqual(SIP_BUDGET_SPEC.providerProtocolLimits.openai_realtime, {});
  const loopback = SIP_BUDGET_SPEC.nonTransferablePolicies.ariLoopbackBooking;
  assert.equal(loopback.mediaPath, FULL_BOOKING_PROFILE.media_path);
  assert.equal(loopback.mediaPath, "ari_loopback");
  assert.equal(loopback.provider, "gemini_live");
  assert.deepEqual(loopback.cases, [...ARI_LOOPBACK_BOOKING_POLICY.cases]);
  assert.deepEqual(loopback.cases, ["B01", "B01-reject"]);
  assert.equal(loopback.maxCallsPerRun, 2);
  assert.equal(loopback.maxTurns, 10);
  assert.equal(loopback.maxCallMs, ARI_LOOPBACK_BOOKING_POLICY.maxCallMs);
  assert.equal(loopback.maxCallMs, 235_000);
  assert.equal(loopback.dialogueConnections, 1);
  assert.equal(loopback.maxRepeatedAnswers, 2);
  assert.equal(loopback.maxReadbackCorrections, 0);
  assert.equal(loopback.maxConfirmationConnections, 3);
  assert.equal(loopback.maxConsentConnections, 1);
  assert.equal(
    loopback.perCallConnections,
    ARI_LOOPBACK_BOOKING_POLICY.maxConnections +
      ARI_LOOPBACK_BOOKING_POLICY.maxConsentConnections,
  );
  assert.equal(loopback.perCallConnections, 5);
  assert.equal(loopback.pairConnections, 10);
  assert.equal(
    loopback.taskMaxBudgetUsdMicros,
    ARI_LOOPBACK_BOOKING_POLICY.taskMaxBudgetUsdMicros,
  );
  assert.equal(loopback.taskMaxBudgetUsdMicros, 8_000_000);
  assert.equal(loopback.transferableToSip, false);

  const dev5 = SIP_BUDGET_SPEC.nonTransferablePolicies.dev5CancelChangePolicy;
  assert.equal(dev5.mediaPath, "ari_loopback");
  assert.equal(dev5.provider, "gemini_live");
  assert.deepEqual(dev5.cases, [...DEV5_CANCEL_CHANGE_POLICY.cases]);
  assert.deepEqual(dev5.cases, ["B02", "B03", "C01-B04"]);
  assert.equal(dev5.maxCallsPerRun, 6);
  assert.equal(dev5.maxTurns, 14);
  assert.equal(dev5.maxCallMs, 355_000);
  assert.equal(dev5.dialogueConnections, 1);
  assert.equal(dev5.maxRepeatedAnswers, 2);
  assert.equal(dev5.maxReadbackCorrections, 1);
  assert.equal(dev5.maxConfirmationConnections, 4);
  assert.equal(dev5.maxConsentConnections, 1);
  assert.equal(
    dev5.perCallConnections,
    DEV5_CANCEL_CHANGE_POLICY.maxConnections +
      DEV5_CANCEL_CHANGE_POLICY.maxConsentConnections,
  );
  assert.equal(dev5.perCallConnections, 6);
  assert.equal(dev5.taskMaxBudgetUsdMicros, 5_000_000);
  assert.equal(dev5.transferableToSip, false);

  // Explicit cross-scenario separation: DEV-4 B01 pair and DEV-5 never share limits or caps.
  for (const field of [
    "maxCallsPerRun",
    "maxTurns",
    "maxCallMs",
    "maxReadbackCorrections",
    "maxConfirmationConnections",
    "perCallConnections",
    "taskMaxBudgetUsdMicros",
  ]) {
    assert.notEqual(loopback[field], dev5[field], field);
  }
  assert.equal(loopback.transferableToSip, false);
  assert.equal(dev5.transferableToSip, false);
});

test("syntheticSipBoundContractForCase anchors repo files, manifest clips, and excludes unsupported cases", () => {
  const repoRoot = resolve(import.meta.dirname, "../../../..");
  const audioManifest = JSON.parse(
    readFileSync(
      resolve(repoRoot, "tests/fixtures/voice-audio-e2e/manifest.json"),
      "utf8",
    ),
  );
  const manifestClips = new Map();
  for (const utt of audioManifest.utterances) {
    manifestClips.set(`${utt.case_id}:${utt.turn_id}`, {
      sha256: utt.transcoded.sha256,
      durationMs: utt.transcoded.duration_ms,
      location: utt.transcoded.location,
    });
  }

  const { cases } = loadCaseMap();
  const expectedSupported = {
    gemini_live: new Set([
      "VA-B01",
      "VA-R03",
      "VA-R06",
      "VA-A02",
      "VA-A04",
      "VA-A05",
    ]),
    openai_realtime: new Set([
      "VA-B01",
      "VA-R03",
      "VA-R06",
      "VA-R05",
      "VA-R01",
      "VA-A02",
      "VA-A04",
      "VA-A05",
    ]),
  };

  for (const provider of providers) {
    let supportedCount = 0;
    for (const row of cases) {
      const contract = syntheticSipBoundContractForCase(row.case_id, provider);
      if (expectedSupported[provider].has(row.case_id)) {
        assert.ok(contract, `${provider} ${row.case_id} should have contract`);
        assert.equal(Object.isFrozen(contract), true);
        supportedCount++;
        const floor = workerMinimumFloorForCase(row.case_id, provider);
        assert.equal(floor.spokenConsentBoundedInWorker, false);
        assert.equal(
          floor.minReconnectDurationSeconds,
          row.case_id === "VA-R06" ? 120 : 60,
        );
        assert.equal(floor.minConfirmationOrTranscriptionDurationSeconds, 60);
        assert.equal(floor.minRecordingConsentDurationSeconds, 60);
        for (const ref of contract.requiredEvidenceRefs) {
          if (ref.startsWith("repo:")) {
            const relPath = ref.slice("repo:".length).split("#")[0];
            assert.equal(
              existsSync(resolve(repoRoot, relPath)),
              true,
              `missing repo anchor: ${relPath}`,
            );
          }
        }
        for (const clip of contract.requiredAudioClips) {
          const expected = manifestClips.get(`${row.case_id}:${clip.turnId}`);
          assert.ok(expected, `missing manifest clip ${clip.turnId}`);
          assert.equal(clip.sha256, expected.sha256);
          assert.equal(clip.durationMs, expected.durationMs);
          assert.equal(clip.location, expected.location);
        }
      } else {
        assert.equal(
          contract,
          null,
          `${provider} ${row.case_id} must NOT have synthetic bound contract`,
        );
      }
    }
    assert.equal(supportedCount, expectedSupported[provider].size);
    for (const id of [
      "VA-A01",
      "VA-B06",
      "VA-C07",
      "VA-G08",
      "VA-G11",
      "VA-R04",
    ]) {
      assert.equal(syntheticSipBoundContractForCase(id, provider), null);
    }
  }

  const b01Floor = workerMinimumFloorForCase("VA-B01", "gemini_live");
  assert.deepEqual(
    b01Floor.requiredAudioClips.map((c) => [c.turnId, c.durationMs]),
    [
      ["utt_b01_01", 12220],
      ["utt_b01_02", 1660],
    ],
  );
  assert.equal(syntheticSipBoundContractForCase("VA-R01", "gemini_live"), null);
  assert.equal(syntheticSipBoundContractForCase("VA-R05", "gemini_live"), null);
});

test("a provider name outside the pinned profiles never selects the fallback tariff", () => {
  assert.equal(preview(["VA-R03"], "unsupported").reason, "budget_unverified");
  assert.equal(
    inspectSipCase("VA-R03", "unsupported").reason,
    "unknown_case_or_provider",
  );
  assert.equal(
    inspectSipCaseDetail("VA-R03", "unsupported").reason,
    "unknown_case_or_provider",
  );
  assert.equal(
    summarizeSipSmoke("unsupported").reason,
    "unknown_case_or_provider",
  );
  assert.equal(
    classifySipCatalog("unsupported").reason,
    "unknown_case_or_provider",
  );
});

test("scenario audio trigger status distinguishes ready material, missing material, and unwired SIP execution", async () => {
  const lib = await loadTriggers({ env: {} });
  const assetShas = new Set(
    lib.playbackAssets.map((asset) => asset.transcoded.sha256),
  );
  const readyIds = new Set([
    "VA-A01",
    "VA-A02",
    "VA-A04",
    "VA-A05",
    "VA-R01",
    "VA-H06",
    "VA-H07",
  ]);
  const expectedMissingRoles = {
    "VA-R03": [{ role: "main", reason: "clip_missing" }],
    "VA-R06": [
      { role: "requestFirst", reason: "clip_missing" },
      { role: "requestSecond", reason: "clip_missing" },
    ],
    "VA-H11": [{ role: "requestCallback", reason: "clip_missing" }],
    "VA-H09": [{ role: "request", reason: "clip_not_recognisable" }],
    "VA-R09": [{ role: "request", reason: "clip_not_recognisable" }],
    "VA-S05": [{ role: "request", reason: "clip_not_recognisable" }],
    "VA-C07": [
      { role: "first", reason: "authorization_required" },
      { role: "followUp", reason: "authorization_required" },
    ],
    "VA-G08": [
      { role: "first", reason: "authorization_required" },
      { role: "followUp", reason: "authorization_required" },
    ],
    "VA-G11": [
      { role: "first", reason: "authorization_required" },
      { role: "followUp", reason: "authorization_required" },
    ],
  };

  assert.equal(scenarioAudioTriggerStatusForCase("UNKNOWN"), null);

  for (const provider of providers) {
    assert.equal(
      inspectSipCaseDetail("UNKNOWN", provider).scenarioAudioTrigger,
      null,
    );
    const report = classifySipCatalog(provider);
    assert.equal(report.triggerCatalogVersion, TRIGGER_CATALOG_VERSION);
    assert.match(report.triggerManifestSha256, /^[a-f0-9]{64}$/u);
    assert.equal(report.counts.scenarioAudioTriggerRequiredCases, 16);
    assert.equal(report.counts.scenarioAudioTriggerMaterialReadyCases, 7);
    assert.equal(report.counts.scenarioAudioTriggerMaterialMissingCases, 9);
    assert.equal(report.counts.scenarioAudioTriggerWiredToSipCases, 0);
    assert.equal(report.counts.formalEstimableCases, 0);
    assert.equal(report.counts.reservableCases, 0);

    for (const entry of report.cases) {
      assert.equal(entry.liveAuthorized, false);
      assert.equal(entry.livePasses, 0);
      assert.equal(entry.reservable, false);
      const status = entry.scenarioAudioTrigger;
      assert.ok(status, `${provider} ${entry.caseId} missing trigger status`);

      if (readyIds.has(entry.caseId)) {
        assert.equal(status.required, true);
        assert.equal(status.transportOnly, false);
        assert.equal(status.materialReady, true);
        assert.equal(status.wiredToSipExecution, false);
        assert.deepEqual(status.missingRoles, []);
        assert.equal(
          entry.missingConditions.includes("scenario_audio_trigger_missing"),
          false,
          `${provider} ${entry.caseId} must not report missing trigger material`,
        );
        assert.equal(
          entry.missingConditions.includes(
            "scenario_audio_trigger_not_wired_to_sip",
          ),
          true,
          `${provider} ${entry.caseId} must report unwired SIP execution`,
        );
      } else if (Object.hasOwn(expectedMissingRoles, entry.caseId)) {
        assert.equal(status.required, true);
        assert.equal(status.transportOnly, false);
        assert.equal(status.materialReady, false);
        assert.equal(status.wiredToSipExecution, false);
        assert.deepEqual(
          status.missingRoles,
          expectedMissingRoles[entry.caseId],
        );
        assert.equal(
          entry.missingConditions.includes("scenario_audio_trigger_missing"),
          true,
          `${provider} ${entry.caseId} must report missing trigger material`,
        );
        assert.equal(
          entry.missingConditions.includes(
            "scenario_audio_trigger_not_wired_to_sip",
          ),
          true,
          `${provider} ${entry.caseId} must report unwired SIP execution`,
        );
      } else {
        assert.equal(status.required, false);
        assert.equal(
          entry.missingConditions.includes("scenario_audio_trigger_missing"),
          false,
        );
        assert.equal(
          entry.missingConditions.includes(
            "scenario_audio_trigger_not_wired_to_sip",
          ),
          false,
        );
      }

      if (entry.missingConditions.includes("scenario_audio_trigger_missing")) {
        const plan = await lib.prepare(entry.caseId);
        const roleReady = (role) =>
          Boolean(
            role &&
            role.recognisable &&
            role.media?.transcoded_sha256 === role.pcmu_sha256 &&
            assetShas.has(role.pcmu_sha256),
          );
        const allReady =
          !plan.transport_only &&
          plan.missing.length === 0 &&
          plan.turns.every(roleReady) &&
          (!plan.detour || roleReady(plan.detour));
        assert.equal(
          allReady,
          false,
          `${provider} ${entry.caseId} is reported missing despite ready trigger plan`,
        );
      }
    }

    // Preserved protocol/SIP-limit refusals on ready trigger cases.
    const r01 = inspectSipCaseDetail("VA-R01", provider);
    if (provider === "gemini_live") {
      assert.equal(
        r01.classification.reason,
        "provider_protocol_has_no_arguments_delta",
      );
      assert.equal(r01.protocolUnsupported, true);
    } else {
      assert.equal(r01.classification.reason, "sip_limits_unverified");
      assert.equal(r01.protocolUnsupported, false);
    }
    for (const id of ["VA-A02", "VA-A04", "VA-A05"]) {
      const detail = inspectSipCaseDetail(id, provider);
      assert.equal(detail.classification.reason, "sip_limits_unverified");
      assert.equal(detail.liveAuthorized, false);
      assert.equal(detail.reservable, false);
    }
  }
});
