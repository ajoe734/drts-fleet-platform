import assert from "node:assert/strict";
import { Socket } from "node:net";
import { after, mock, test } from "node:test";
import { loadCaseMap } from "../case-map/case-map.mjs";
import {
  plannedProviderSessionsForCase,
  previewBudgetWithReadonlyProbe as preview,
  reserveRunBudget,
} from "../../../../tools/voice-d2-live-provider/budget-and-privacy.mjs";
import { evaluateAllCases } from "../../../../tools/voice-d2-live-provider/scenario-evaluator.mjs";
import {
  TASK_MAX_BUDGET_USD as FULL_BOOKING_TASK_MAX_BUDGET_USD,
  cases as FULL_BOOKING_CASES,
  maxCallMs as FULL_BOOKING_MAX_CALL_MS,
  maxConnections as FULL_BOOKING_MAX_CONNECTIONS,
  maxConsentConnections as FULL_BOOKING_MAX_CONSENT_CONNECTIONS,
  profile as FULL_BOOKING_PROFILE,
} from "./full-booking/policy.mjs";
import {
  SIP_BUDGET_SPEC,
  classifySipCatalog,
  inspectSipCase,
  inspectSipCaseDetail,
  providerProtocolLimitForCase,
  sipBudgetSpecSha256,
  summarizeSipSmoke,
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
  assert.deepEqual(loopback.cases, [...FULL_BOOKING_CASES]);
  assert.equal(loopback.maxCallMs, FULL_BOOKING_MAX_CALL_MS);
  assert.equal(
    loopback.perCallConnections,
    FULL_BOOKING_MAX_CONNECTIONS + FULL_BOOKING_MAX_CONSENT_CONNECTIONS,
  );
  assert.equal(loopback.perCallConnections, 5);
  assert.equal(loopback.pairConnections, 10);
  assert.equal(
    loopback.taskMaxBudgetUsdMicros,
    Math.round(FULL_BOOKING_TASK_MAX_BUDGET_USD * 1_000_000),
  );
  assert.equal(loopback.transferableToSip, false);
  assert.equal(
    SIP_BUDGET_SPEC.nonTransferablePolicies.dev5CancelChangePolicy
      .transferableToSip,
    false,
  );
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
